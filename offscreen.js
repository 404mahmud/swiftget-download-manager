// SwiftGet download engine. Runs in the offscreen document so it can hold
// long-lived fetch streams, own the writer worker and create blob URLs.

import { parseContentDisposition } from './lib/util.js';
import { parsePlaylist, ivForSegment, describeVariant } from './lib/hls.js';
import { parseMpd, segmentsFor, liveSegments } from './lib/dash.js';
import {
  mergeInits, cleanInit, rewriteFragments, parseSidx, trackTimescales, firstTimes, DrmError,
  defaultDurations, timeSpans, codecSignature, reserveDuration
} from './lib/mp4.js';
import { LiveCursor, LiveClock } from './lib/live.js';
import { TsJoiner, looksLikeTs, streamTypeForCodecs } from './lib/ts.js';
import { pickSubtitles, joinVtt, toSrt } from './lib/subs.js';
import { soundInit, soundFragments, readIndex, planSound, soundPiece } from './lib/sound.js';
import { Remuxer } from './lib/remux.js';
import { WebmJoiner, joinInits, parseCues, readInit } from './lib/webm.js';
import { parseChecksum } from './lib/hash.js';

const MIN_SPLIT = 512 * 1024;      // never split a segment below 2 x this
const PROGRESS_MS = 500;
const tasks = new Map();           // id -> task
const blobUrls = new Map();        // id -> blob url
let opts = { speedLimitKB: 0, retries: 5 };

// ---------------------------------------------------------------- writer worker

const writer = new Worker('writer.js', { type: 'module' });
const pending = new Map();
let reqSeq = 0;

writer.onmessage = e => {
  const m = e.data;
  if (m.op === 'writeError') {
    const t = tasks.get(m.id);
    if (t) t.fail('Disk write failed: ' + m.error);
    return;
  }
  const p = pending.get(m.reqId);
  if (!p) return;
  pending.delete(m.reqId);
  if (m.ok) p.resolve(m.result);
  else p.reject(new Error(m.error));
};

function writerCall(op, id, extra = {}) {
  return new Promise((resolve, reject) => {
    const reqId = ++reqSeq;
    pending.set(reqId, { resolve, reject });
    writer.postMessage({ op, id, reqId, ...extra });
  });
}

function writerWrite(id, at, chunk) {
  const buf = chunk.byteOffset === 0 && chunk.byteLength === chunk.buffer.byteLength
    ? chunk.buffer
    : chunk.slice().buffer;
  writer.postMessage({ op: 'write', id, at, buf }, [buf]);
}

async function tempFile(id) {
  const dir = await navigator.storage.getDirectory();
  const fh = await dir.getFileHandle(`${id}.part`);
  return fh.getFile();
}

// ---------------------------------------------------------------- checksum worker

let hasher = null;
const hashing = new Map(); // id -> { resolve, reject }
function hashFile(file, algo) {
  if (!hasher) {
    hasher = new Worker('hasher.js', { type: 'module' });
    hasher.onmessage = e => {
      const { id, hex, error } = e.data;
      const p = hashing.get(id);
      if (!p || (!hex && !error)) return; // progress
      hashing.delete(id);
      if (hex) p.resolve(hex);
      else p.reject(new Error(error));
    };
  }
  return new Promise((resolve, reject) => {
    const id = ++reqSeq;
    hashing.set(id, { resolve, reject });
    hasher.postMessage({ id, file, algo });
  });
}

// ---------------------------------------------------------------- helpers

function emit(type, id, data = {}) {
  chrome.runtime.sendMessage({ from: 'engine', type, id, ...data }).catch(() => {});
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

// This page stays open as long as Chrome runs, unlike the service worker.
self.addEventListener('online', () => emit('online', null));

/** Two soft notes, for "everything has finished". */
async function chime() {
  const ac = new AudioContext();
  await ac.resume();
  const out = ac.createGain();
  out.gain.value = 0.25;
  out.connect(ac.destination);
  [[659.25, 0], [987.77, 0.18]].forEach(([hz, at]) => {
    const tone = ac.createOscillator(), vol = ac.createGain(), t0 = ac.currentTime + 0.05 + at;
    tone.frequency.value = hz;
    vol.gain.setValueAtTime(0, t0);
    vol.gain.linearRampToValueAtTime(1, t0 + 0.02);
    vol.gain.exponentialRampToValueAtTime(0.001, t0 + 0.9);
    tone.connect(vol).connect(out);
    tone.start(t0);
    tone.stop(t0 + 1);
  });
  setTimeout(() => ac.close(), 1600);
  return ac.state;
}

class HttpError extends Error {
  constructor(status, statusText) {
    super(status === 401 ? 'This server asks for a user name and password. Add them in Options, under Site logins, then resume.'
      : `Server responded ${status}${statusText ? ' ' + statusText : ''}`);
    this.status = status;
    this.fatal = status >= 400 && status < 500 && status !== 408 && status !== 429;
  }
}

function fatal(message) {
  return Object.assign(new Error(message), { fatal: true });
}

// Global token-bucket speed limiter shared by all connections.
// A website with its own limit has a second bucket.
const buckets = new Map();
function bucketWait(name, limitKB, n) {
  const rate = (limitKB || 0) * 1024;
  if (!rate) return 0;
  const now = performance.now();
  const b = buckets.get(name) || { tokens: 0, last: now };
  buckets.set(name, b);
  b.tokens = Math.min(rate, b.tokens + ((now - b.last) / 1000) * rate) - n;
  b.last = now;
  return b.tokens < 0 ? (-b.tokens / rate) * 1000 : 0;
}
async function throttle(n, site) {
  const wait = Math.max(bucketWait('', opts.speedLimitKB, n), site ? bucketWait(site, (opts.siteLimits || {})[site], n) : 0);
  if (wait) await sleep(wait);
}

// A fast server can deliver megabytes at once. With a speed limit they are passed on in
// small pieces, so the download moves evenly and a new limit counts at once.
function evenly(reader, site) {
  let rest = null;
  return {
    cancel: () => reader.cancel(),
    async read() {
      if (!rest) {
        const got = await reader.read();
        if (got.done) return got;
        rest = got.value;
      }
      const limited = opts.speedLimitKB || (site && (opts.siteLimits || {})[site]);
      let value = rest;
      if (limited && rest.length > 65536) {
        value = rest.slice(0, 32768); // a copy: the writer takes the whole buffer away
        rest = rest.subarray(32768);
      } else rest = null;
      return { done: false, value };
    }
  };
}

function fetchOpts(signal, headers = {}) {
  return { headers, credentials: 'include', signal, cache: 'no-store', redirect: 'follow' };
}

async function fetchBytes(url, range, signal) {
  const headers = range ? { Range: `bytes=${range.offset}-${range.length === Infinity ? '' : range.offset + range.length - 1}` } : {};
  const r = await fetch(url, fetchOpts(signal, headers));
  if (!r.ok) throw new HttpError(r.status, r.statusText);
  const buf = new Uint8Array(await r.arrayBuffer());
  if (range && r.status === 200 && (buf.length > range.length || range.length === Infinity)) {
    return buf.subarray(range.offset, range.offset + range.length);
  }
  return buf;
}

// Part of a file, from a server that is known to send parts.
async function fetchPart(url, offset, length, signal) {
  const r = await fetch(url, fetchOpts(signal, { Range: `bytes=${offset}-${offset + length - 1}` }));
  if (!r.ok) throw new HttpError(r.status, r.statusText);
  if (r.status !== 206) {
    r.body.cancel().catch(() => {});
    throw fatal('This server cannot send parts of a file, so the sound cannot be saved separately');
  }
  return { data: new Uint8Array(await r.arrayBuffer()), total: Number((/\/(\d+)\s*$/.exec(r.headers.get('content-range') || '') || [])[1]) || 0 };
}

async function fetchText(url, signal) {
  const r = await fetch(url, fetchOpts(signal));
  if (!r.ok) throw new HttpError(r.status, r.statusText);
  return { text: await r.text(), url: r.url || url, date: Date.parse(r.headers.get('date') || '') / 1000 + (Number(r.headers.get('age')) || 0) || null };
}

function segDone(s) {
  return s.end !== null && s.start + s.pos > s.end;
}

function replaceExt(path, ext) {
  const slash = path.lastIndexOf('/');
  const dir = path.slice(0, slash + 1);
  let name = path.slice(slash + 1);
  const dot = name.lastIndexOf('.');
  if (dot > 0) name = name.slice(0, dot);
  return `${dir}${name}.${ext}`;
}

// ---------------------------------------------------------------- base task

class BaseTask {
  constructor(rec) {
    this.id = rec.id;
    this.url = rec.url;
    this.filename = rec.filename || '';
    this.connections = rec.connections || 8;
    this.downloaded = rec.downloaded || 0;
    this.size = rec.size || null;
    this.site = rec.site || null;
    this.expected = rec.type === 'http' ? parseChecksum(rec.expected) : null;
    // Direct mode: write straight into the user's chosen folder.
    this.direct = rec.direct ? { path: rec.savePath, diskName: rec.diskName || null } : null;
    this.abort = new AbortController();
    this.stopped = false;
    this.failed = false;
    this.finished = false;
    this.speed = 0;
    this.windowBytes = 0;
    this.windowStart = performance.now();
    this.timer = null;
    this.extraPatch = {};
  }

  async openWriter() {
    // Paused meanwhile: go no further, or this run would touch a file that is no longer its own.
    const gone = () => { if (this.stopped) throw new DOMException('Paused', 'AbortError'); };
    gone();
    const r = await writerCall('open', this.id, { direct: this.direct });
    if (this.direct && r.diskName) {
      this.direct.diskName = r.diskName;
      this.disk = { diskName: r.diskName, diskPath: r.diskPath };
      Object.assign(this.extraPatch, this.disk);
    }
    gone();
    return r;
  }

  startProgress() {
    if (this.timer) return;
    this.timer = setInterval(() => this.report(), PROGRESS_MS);
  }

  measure() {
    const now = performance.now();
    const elapsed = (now - this.windowStart) / 1000;
    if (elapsed > 0.2) {
      const inst = this.windowBytes / elapsed;
      this.speed = this.speed ? this.speed * 0.6 + inst * 0.4 : inst;
      this.windowBytes = 0;
      this.windowStart = now;
    }
  }

  // Direct mode only: data reaches the real file when committed, so commit now
  // and then (each commit copies the file, hence the spacing) and remember the
  // matching state for crash recovery.
  maybeCheckpoint() {
    if (!this.direct || this.stopped || this.finished || this.checkpointing) return;
    if (this.resumable === false) return;
    const now = Date.now();
    if (!this.ckpt) this.ckpt = { at: now, bytes: this.downloaded };
    if (now - this.ckpt.at < (opts.checkpointMs || 60000)) return;
    if (this.downloaded - this.ckpt.bytes < Math.max(1 << 20, this.ckpt.bytes * 0.25)) return;
    const p = this.patch();
    const state = { downloaded: p.downloaded, segments: p.segments || [], hls: p.hls || null };
    this.checkpointing = true;
    writerCall('commit', this.id)
      .then(() => {
        this.ckpt = { at: Date.now(), bytes: state.downloaded };
        if (!this.stopped && !this.finished) emit('progress', this.id, { patch: { checkpoint: state } });
      })
      .catch(() => {})
      .finally(() => { this.checkpointing = false; });
  }

  report() {
    this.maybeCheckpoint();
    this.measure();
    const patch = { ...this.patch(), ...this.extraPatch, speed: Math.round(this.speed) };
    this.extraPatch = {};
    emit('progress', this.id, { patch });
  }

  stopTimer() {
    clearInterval(this.timer);
    this.timer = null;
  }

  fail(message, extra = {}) {
    if (this.failed || this.stopped) return;
    this.failed = true;
    this.stopped = true;
    this.abort.abort();
    this.stopTimer();
    this.report();
    writerCall('close', this.id).catch(() => {});
    tasks.delete(this.id);
    emit('failed', this.id, { error: message, ...extra });
  }

  // The file can only be read here: once saved by Chrome it is out of the extension's reach.
  async checkFile(file) {
    if (!this.expected && !opts.hashFiles) return;
    this.extraPatch.checking = true;
    this.report();
    const algo = this.expected ? this.expected.algo : 'SHA-256';
    try {
      const hex = await hashFile(file || await writerCall('file', this.id, { direct: this.direct }), algo);
      this.extraPatch.check = { algo, hex, ok: this.expected ? hex === this.expected.hex : null };
    } catch (e) {
      console.warn('Could not check the file', e);
    }
    this.extraPatch.checking = false;
  }

  async complete(expectedSize) {
    if (this.finished || this.failed) return;
    this.finished = true;
    this.stopped = true;
    this.stopTimer();
    let size, file;
    try {
      size = await writerCall('close', this.id);
      if (!this.direct) {
        file = await tempFile(this.id);
        size = file.size;
      }
      if (expectedSize && size !== expectedSize) {
        throw new Error(`Size mismatch: expected ${expectedSize} bytes, got ${size}`);
      }
    } catch (e) {
      this.finished = false;
      this.stopped = false;
      this.fail(e.message);
      return;
    }
    this.downloaded = size;
    this.size = size;
    this.speed = 0;
    await this.checkFile(file);
    this.report();
    tasks.delete(this.id);
    if (this.direct) {
      emit('complete', this.id, { direct: true, size });
      return;
    }
    const old = blobUrls.get(this.id);
    if (old) URL.revokeObjectURL(old);
    // An explicit binary type stops Chrome from sniffing the bytes and renaming the file (e.g. to .txt).
    const url = URL.createObjectURL(new Blob([file], { type: 'application/octet-stream' }));
    blobUrls.set(this.id, url);
    emit('complete', this.id, { blobUrl: url, size });
  }
}

// ---------------------------------------------------------------- HTTP task

class HttpTask extends BaseTask {
  constructor(rec) {
    super(rec);
    this.resumable = rec.resumable;
    this.segments = (rec.segments || []).map(s => ({ start: s.start, end: s.end, pos: s.pos, active: false }));
    this.workers = new Set();
    this.finalUrl = rec.finalUrl;
    this.sources = [rec.url, ...(rec.mirrors || [])]; // the same file at other addresses
    this.bad = new Set();
    if (this.sources.length > 1) this.extraPatch.source = null;
  }

  // Another connection may have moved to the next address already.
  leave(failed) {
    if (this.url !== failed) return true;
    this.switching = this.switching || this.nextSource().finally(() => { this.switching = null; });
    return this.switching;
  }

  // Goes on from the next address that has the same file. False when there is none.
  async nextSource() {
    this.bad.add(this.url);
    for (const url of this.sources) {
      if (this.bad.has(url) || this.stopped) continue;
      this.bad.add(url);
      const signal = AbortSignal.any([this.abort.signal, AbortSignal.timeout(30000)]);
      const read = (at, length) => writerCall('read', this.id, { at, length });
      const res = await compareWith({ url, size: this.size, segments: this.segments, read, signal }).catch(e => ({ same: false, why: e.message }));
      if (!res.same) { console.warn(`[${this.id}] mirror not used: ${res.why}`); continue; }
      this.useSource(url);
      this.resumable = true;
      return true;
    }
    return false;
  }

  useSource(url) {
    this.url = url;
    this.extraPatch.source = url;
  }

  patch() {
    const eta = this.size && this.speed > 0 ? (this.size - this.downloaded) / this.speed : null;
    return {
      downloaded: this.downloaded,
      size: this.size,
      resumable: this.resumable,
      finalUrl: this.finalUrl,
      eta,
      segments: this.segments.map(s => ({ ...s }))
    };
  }

  async fetchRange(start, end) {
    const headers = { Range: `bytes=${start}-${end === null || end === undefined ? '' : end}` };
    const resp = await fetch(this.url, fetchOpts(this.abort.signal, headers));
    if (!resp.ok) throw new HttpError(resp.status, resp.statusText);
    return resp;
  }

  async run() {
    await this.openWriter();
    const canResume = this.resumable && this.size && this.segments.length;
    if (canResume) {
      emit('started', this.id);
      this.startProgress();
      if (this.segments.every(segDone)) return this.complete(this.size);
      this.fill();
      return;
    }

    // Fresh start (or a server that can't resume): probe with the first connection.
    this.segments = [];
    this.downloaded = 0;
    await writerCall('truncate', this.id, { size: 0 });
    let resp, problem;
    for (const url of this.sources) {
      try {
        if (url !== this.url) this.useSource(url);
        resp = await this.firstResponse();
        break;
      } catch (e) {
        if (this.stopped) throw e;
        this.bad.add(url);
        // What is wrong with the address itself matters most, unless trying again could help elsewhere.
        if (!problem || (problem.fatal && !e.fatal)) problem = e;
      }
    }
    if (!resp) throw problem;
    const h = resp.headers;
    const encoded = (h.get('content-encoding') || 'identity').toLowerCase() !== 'identity';
    let size = null;
    if (resp.status === 206) {
      const m = /\/(\d+)\s*$/.exec(h.get('content-range') || '');
      if (m) size = Number(m[1]);
      this.resumable = !!size && !encoded;
    } else {
      const len = Number(h.get('content-length'));
      if (len > 0 && !encoded) size = len;
      this.resumable = false;
    }
    if (size === null) this.resumable = false;
    this.size = size;
    this.finalUrl = resp.url || this.url;
    const serverFilename = parseContentDisposition(h.get('content-disposition'));
    Object.assign(this.extraPatch, { mime: (h.get('content-type') || '').split(';')[0], ...(serverFilename ? { serverFilename } : {}) });

    const seg = { start: 0, end: size ? size - 1 : null, pos: 0, active: false };
    this.segments.push(seg);
    emit('started', this.id);
    this.report();
    this.startProgress();
    if (size === 0) return this.complete(0);
    this.spawn(seg, resp);
    this.fill();
  }

  async firstResponse() {
    let resp;
    try {
      resp = await this.fetchRange(0, null);
    } catch (e) {
      // Refused before any data arrived: the background may hand it to Chrome instead.
      if (e instanceof HttpError && e.fatal) e.rejected = true;
      throw e;
    }
    const ctype = (resp.headers.get('content-type') || '').toLowerCase();
    if (ctype.startsWith('text/html') && !/\.(html?|xhtml|php|aspx?)$/i.test(this.filename || '')) {
      resp.body && resp.body.cancel().catch(() => {});
      throw Object.assign(new Error('The server sent a web page instead of the file (the link may need a login or have expired)'), { fatal: true, rejected: true });
    }
    return resp;
  }

  spawn(seg, resp) {
    seg.active = true;
    const p = this.runSegment(seg, resp).finally(() => {
      seg.active = false;
      this.workers.delete(p);
      if (!this.stopped) {
        this.fill();
        this.checkDone();
      }
    });
    this.workers.add(p);
  }

  // Keep `connections` workers busy: resume idle segments first, then split the
  // biggest remaining piece in half (dynamic segmentation).
  fill() {
    if (this.stopped) return;
    if (!this.resumable || !this.size) return;
    while (this.workers.size < this.connections) {
      const idle = this.segments.find(s => !s.active && !segDone(s));
      if (idle) {
        this.spawn(idle);
        continue;
      }
      let best = null, bestRemain = 0;
      for (const s of this.segments) {
        if (!s.active) continue;
        const remain = s.end - (s.start + s.pos) + 1;
        if (remain > bestRemain) { best = s; bestRemain = remain; }
      }
      if (!best || bestRemain < MIN_SPLIT * 2) break;
      const mid = best.start + best.pos + Math.floor(bestRemain / 2);
      const ns = { start: mid, end: best.end, pos: 0, active: false };
      best.end = mid - 1;
      this.segments.push(ns);
      this.segments.sort((a, b) => a.start - b.start);
      this.spawn(ns);
    }
  }

  checkDone() {
    if (this.stopped || this.workers.size) return;
    if (this.segments.every(segDone)) this.complete(this.size);
  }

  async runSegment(seg, resp) {
    let attempts = 0;
    while (!this.stopped && !segDone(seg)) {
      const from = this.url;
      try {
        if (!resp) {
          const at = seg.start + seg.pos;
          if (!this.resumable && at > 0) throw fatal('Connection lost and the server does not support resuming');
          resp = await this.fetchRange(at, seg.end);
          if (this.resumable && resp.status !== 206) throw fatal('Server stopped accepting range requests');
        }
        const reader = evenly(resp.body.getReader(), this.site);
        resp = null;
        let endedEarly = true;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          await throttle(value.length, this.site);
          if (this.stopped) { reader.cancel().catch(() => {}); endedEarly = false; break; }
          let chunk = value;
          if (seg.end !== null) {
            const remaining = seg.end - (seg.start + seg.pos) + 1;
            if (remaining <= 0) { reader.cancel().catch(() => {}); endedEarly = false; break; }
            if (chunk.length > remaining) chunk = chunk.subarray(0, remaining);
          }
          const len = chunk.length; // read before the buffer is transferred to the writer
          writerWrite(this.id, seg.start + seg.pos, chunk);
          seg.pos += len;
          this.downloaded += len;
          this.windowBytes += len;
          attempts = 0;
          if (segDone(seg)) { reader.cancel().catch(() => {}); endedEarly = false; break; }
        }
        if (seg.end === null) {
          // Unknown length: the stream ending is the end of the file.
          seg.end = seg.start + seg.pos - 1;
          this.size = this.downloaded;
          return;
        }
        if (endedEarly && !segDone(seg) && !this.stopped) throw new Error('Connection closed early');
      } catch (e) {
        resp = null;
        if (this.stopped) return;
        attempts++;
        console.warn(`[${this.id}] bytes ${seg.start + seg.pos}-${seg.end}: attempt ${attempts} failed:`, e.message || e);
        if (this.sources.length > 1 && (e.fatal || attempts > Math.min(1, opts.retries)) && await this.leave(from)) {
          attempts = 0;
          continue;
        }
        if (this.stopped) return;
        if (e.fatal || attempts > opts.retries) {
          this.fail(e.message || String(e), { temporary: !e.fatal });
          return;
        }
        await sleep(Math.min(1000 * 2 ** (attempts - 1), 15000));
      }
    }
  }

  async pause() {
    this.stopped = true;
    this.abort.abort();
    await Promise.allSettled([...this.workers]);
    this.stopTimer();
    await writerCall('close', this.id).catch(() => {});
    tasks.delete(this.id);
    if (!this.resumable) {
      return { downloaded: 0, segments: [], speed: 0, eta: null };
    }
    return {
      downloaded: this.downloaded,
      size: this.size,
      resumable: this.resumable,
      speed: 0,
      eta: null,
      segments: this.segments.map(s => ({ start: s.start, end: s.end, pos: s.pos, active: false }))
    };
  }
}

// ---------------------------------------------------------------- stream task (HLS + DASH)
//
// A stream is turned into a plan: an optional init segment plus an ordered list
// of jobs (media segments of the video track and, when separate, the audio
// track, interleaved by time). Jobs download in parallel but are written in
// order, and each one is transformed on the way so the two tracks end up in a
// single file: fMP4 fragments get their track ids rewritten, TS audio gets
// renumbered into the video's transport stream.

class StreamTask extends BaseTask {
  constructor(rec) {
    super(rec);
    this.kind = rec.type; // 'hls' | 'dash' | 'mp4' (only the sound of a file)
    this.hls = { ...(rec.hls || { total: 0, done: 0, written: 0 }) };
    this.workers = new Set();
    this.results = new Map();
    this.keys = new Map();
    this.waiters = [];
  }

  patch() {
    const { total, done, written } = this.hls;
    let eta = null;
    if (done > 0 && total && this.speed > 0) {
      const estimate = (written / done) * total;
      eta = Math.max(0, estimate - written) / this.speed;
    }
    if (this.hls.live && this.hls.limitMin) eta = Math.max(0, this.hls.limitMin * 60 - (this.hls.seconds || 0));
    return { downloaded: written, size: null, eta, resumable: true, hls: { ...this.hls } };
  }

  // ---- planning

  // Reads the playlists of the chosen quality and audio track. Live recording calls it
  // again when a playlist address stops working, so choices are also remembered by name.
  async resolveHls() {
    const sig = this.abort.signal;
    let { text, url } = await fetchText(this.url, sig);
    let pl = parsePlaylist(text, url);
    let audioPl = null;
    let audioCodecs = '';
    let audioAt = null;
    if (pl.type === 'master') {
      if (!pl.variants.length) throw new Error('Playlist has no streams');
      // One picture playlist can be listed several times with different sound (AAC,
      // Dolby...): match the chosen audio track, else prefer AAC.
      const variantKey = v => `${v.resolution}|${v.bandwidth}`;
      const audioKey = a => `${a.name}|${a.lang}`;
      let same = pl.variants.filter(v => v.url === this.hls.variantUrl);
      if (!same.length && this.hls.variantKey) same = pl.variants.filter(v => variantKey(v) === this.hls.variantKey);
      const chosen = this.hls.audioUrl && pl.audio.find(a => a.url === this.hls.audioUrl);
      const variant = same.find(v => chosen && v.audioGroup === chosen.group) ||
        same.find(v => /mp4a/i.test(v.codecs)) || same[0] || pl.variants[0];
      this.hls.variantUrl = variant.url;
      this.hls.variantKey = variantKey(variant);
      this.hls.quality = describeVariant(variant);
      audioCodecs = variant.codecs;
      if (this.hls.audioUrl === undefined) {
        const group = pl.audio.filter(a => a.group === variant.audioGroup);
        const pick = group.find(a => a.isDefault) || group[0];
        this.hls.audioUrl = pick ? pick.url : null;
      } else if (this.hls.audioUrl && !chosen && this.hls.audioKey) {
        const pick = pl.audio.find(a => a.group === variant.audioGroup && audioKey(a) === this.hls.audioKey);
        if (pick) this.hls.audioUrl = pick.url;
      }
      const track = pl.audio.find(a => a.url === this.hls.audioUrl);
      if (track) this.hls.audioKey = audioKey(track);
      const subs = pl.subtitles.filter(t => !variant.subGroup || t.group === variant.subGroup);
      this.subTracks = pickSubtitles(subs, this.hls.subChoice, opts.subtitles !== false, navigator.language)
        .map(t => ({ kind: 'hls', id: t.id, url: t.url, lang: t.lang, name: t.name, forced: t.forced }));
      ({ text, url } = await fetchText(variant.url, sig));
      pl = parsePlaylist(text, url);
      if (pl.type !== 'media') throw new Error('Unexpected nested master playlist');
      if (this.hls.audioUrl) {
        const a = await fetchText(this.hls.audioUrl, sig);
        audioPl = parsePlaylist(a.text, a.url);
        audioAt = a.url;
        if (audioPl.type !== 'media') audioPl = null;
      }
    }
    if (this.hls.sound) {
      this.subTracks = [];
      if (audioPl) [pl, url, audioPl, audioAt] = [audioPl, audioAt, null, null]; // the picture is not needed at all
    }
    this.checkKeys(pl, audioPl);
    return { pl, audioPl, audioCodecs, videoAt: url, audioAt };
  }

  checkKeys(...lists) {
    for (const p of lists.filter(Boolean)) {
      if (p.segments.some(s => s.key && (s.key.method !== 'AES-128' || (s.key.format && s.key.format !== 'identity')))) {
        throw new DrmError();
      }
    }
  }

  async planHls() {
    const found = await this.resolveHls();
    const { pl, audioCodecs } = found;
    let { audioPl } = found;
    this.hls.live = pl.live || !!this.hls.seconds; // a paused recording whose stream has ended stays a recording
    if (this.hls.live && !pl.segments.length) throw fatal('This live stream has no video yet. Try again once it has started.');

    let mode = pl.hasMap ? 'mp4' : 'ts';
    if (audioPl) {
      if (pl.hasMap && audioPl.hasMap) mode = 'mp4merge';
      else if (!pl.hasMap && !audioPl.hasMap) mode = 'tsmerge';
      else {
        console.warn('Video and audio use different containers; saving video only');
        audioPl = null;
      }
    }
    if (this.hls.live) {
      found.audioPl = audioPl;
      return this.planLive(new HlsSource(this, found), mode, audioCodecs);
    }

    const jobs = [];
    const addTrack = (p, track) => {
      let t = 0;
      for (const s of p.segments) {
        jobs.push({ track, url: s.url, range: s.range, key: s.key, seq: s.seq, time: t, gen: String(s.disc) });
        t += s.duration;
      }
    };
    addTrack(pl, 'v');
    if (audioPl) addTrack(audioPl, 'a');

    let init = null;
    if (mode === 'mp4' || mode === 'mp4merge') {
      const vMap = pl.segments[0].map;
      const vInit = await this.fetchMaybeEncrypted(vMap.url, vMap.range);
      if (mode === 'mp4merge') {
        const aMap = audioPl.segments[0].map;
        init = mergeInits(vInit, await this.fetchMaybeEncrypted(aMap.url, aMap.range));
      } else {
        init = this.ownInit(vInit);
      }
    }
    return this.planTs({ jobs, init, mode, ext: mode === 'ts' || mode === 'tsmerge' ? 'ts' : this.hls.sound ? 'm4a' : 'mp4', audioCodecs });
  }

  // Init segment for a file with one source track. With "sound only" the picture is left out.
  ownInit(raw) {
    if (!this.hls.sound) return cleanInit(raw);
    const { init, from } = soundInit(raw);
    this.soundFrom = from;
    return init;
  }

  // Only the sound of an ordinary MP4 file: its index says where the sound is.
  async planFile() {
    const sig = this.abort.signal;
    const { total } = await fetchPart(this.url, 0, 16, sig);
    if (!total) throw fatal('This server cannot send parts of a file, so the sound cannot be saved separately');
    const moov = await readIndex(async (at, n) => (await fetchPart(this.url, at, n, sig)).data, total);
    this.sound = planSound(moov);
    this.hls.quality = '';
    return { jobs: this.sound.jobs.map(j => ({ ...j, url: this.url, whole: true })), init: this.sound.init, mode: 'sound', ext: 'm4a' };
  }

  // Stores a .ts stream as MP4 when its picture and sound allow it. The choice is made
  // once: a download that was started as .ts continues as .ts.
  async planTs(plan) {
    if (plan.mode !== 'ts' && plan.mode !== 'tsmerge') return plan;
    const { jobs } = plan;
    const both = plan.mode === 'tsmerge';
    const live = this.hls.live;
    const going = this.hls.done && (live || this.hls.total === jobs.length);
    const { sound } = this.hls;
    if (going && this.hls.remux) return { ...plan, mode: 'remux', ext: this.hls.remux.sps ? 'mp4' : 'm4a', joined: both };
    if (!sound && (going || opts.tsToMp4 === false)) return plan;
    const first = async track => {
      for (const job of jobs.filter(j => j.track === track).slice(0, live ? 3 : 1)) {
        try {
          const data = await this.segment(job, this.netSignal(30000));
          job.ready = data;
          return data;
        } catch (e) {
          if (sound && !live) throw e;
          if (this.stopped || !live) return null; // the download itself reports what is wrong
        }
      }
      return null;
    };
    const [v, a] = await Promise.all([first('v'), both ? first('a') : null]);
    if (!v && sound) throw new Error('The sound could not be read');
    if (!v || (both && !a)) return plan;
    let found = null;
    try { found = Remuxer.plan(v, a, { live, sound }); } catch (e) { console.warn('Keeping .ts:', e); }
    if (!found && sound) throw fatal('This video has no sound that can be saved separately');
    if (!found) return plan;
    this.hls.remux = found.state;
    this.hls.done = 0;
    const { init, slots } = reserveDuration(found.init);
    this.hls.slots = slots;
    return { ...plan, mode: 'remux', init, ext: found.ext, joined: both };
  }

  async planDash() {
    const sig = this.abort.signal;
    const { text, url, date } = await fetchText(this.url, sig);
    const mpd = parseMpd(text, url);
    if (mpd.drm) throw new DrmError();
    if (mpd.live || this.hls.seconds) return this.planLiveDash(mpd, url, date);
    const pickMp4 = list => list.filter(r => !/webm/i.test(r.mimeType)).concat(list.filter(r => /webm/i.test(r.mimeType)));
    const videos = pickMp4(mpd.videos);
    const audios = pickMp4(mpd.audios);
    const muxed = this.hls.sound && !audios.length; // sound inside the picture's segments
    const video = this.hls.sound && !muxed ? null : videos.find(r => r.id === this.hls.videoRep) || videos[0] || null;
    let audio = this.hls.audioRep === 'none' && !this.hls.sound ? null : (audios.find(r => r.id === this.hls.audioRep) || audios[0] || null);
    if (!video && !audio) throw new Error('Manifest has no playable video or audio');
    this.subTracks = this.hls.sound ? [] : pickSubtitles(mpd.subs, this.hls.subChoice, opts.subtitles !== false, navigator.language)
      .map(r => ({ kind: 'dash', id: r.id, rep: r, lang: r.lang, name: r.name, forced: r.forced, duration: mpd.duration }));
    this.hls.videoRep = video ? video.id : null;
    this.hls.audioRep = audio ? audio.id : 'none';
    this.hls.quality = video ? video.label : audio.label;
    const isWebm = r => /webm/i.test(r.mimeType);
    if (video && audio && isWebm(video) !== isWebm(audio)) {
      // WebM and MP4 cannot share a file: take the sound that comes in the picture's format.
      const fits = audios.filter(r => isWebm(r) === isWebm(video));
      audio = fits.find(r => r.lang === audio.lang) || fits[0];
      if (!audio) throw fatal('The picture and sound of this stream use different formats (WebM and MP4), which cannot be joined. Choose another quality.');
      this.hls.audioRep = audio.id;
    }
    const webm = isWebm(video || audio);

    const jobs = [];
    const inits = {};
    for (const [rep, track] of [[video, 'v'], [audio, 'a']]) {
      if (!rep) continue;
      const s = segmentsFor(rep, mpd.duration);
      let segs = s.segments;
      if (s.init) inits[track] = await fetchBytes(s.init.url, s.init.range, sig);
      if (s.sidx) {
        const idx = await fetchBytes(s.sidx.url, s.sidx.range, sig);
        if (webm) {
          const { segmentStart, scale } = readInit(inits[track]);
          segs = parseCues(idx, segmentStart, scale).map(r => ({ url: s.sidx.url, range: { offset: r.offset, length: r.length }, time: r.time }));
        } else segs = parseSidx(idx, s.sidx.range.offset).map(r => ({ url: s.sidx.url, range: { offset: r.offset, length: r.length }, time: r.time }));
      }
      if (s.single && video && audio) throw fatal('This DASH stream stores each track as one plain file, which SwiftGet cannot join');
      for (const seg of segs) jobs.push({ track, url: seg.url, range: seg.range, time: seg.time });
    }
    let init = null;
    let mode = 'mp4';
    if (video && audio) {
      if (!inits.v || !inits.a) throw new Error('Stream is missing its initialization segments');
      if (webm) {
        const joined = joinInits(inits.v, inits.a);
        init = joined.init;
        mode = 'webm';
        if (!this.hls.done || !this.hls.webm || this.hls.total !== jobs.length) Object.assign(this.hls, { done: 0, webm: joined.state });
      } else {
        init = mergeInits(inits.v, inits.a);
        mode = 'mp4merge';
      }
    } else {
      const rep = video || audio;
      const only = inits.v || inits.a || null;
      if (muxed && (/webm/i.test(rep.mimeType) || !only)) throw fatal('This video has no sound that can be saved separately');
      if (/webm/i.test(rep.mimeType) || !only) {
        // WebM or one plain file: plain concatenation is already a valid file.
        mode = 'raw';
        init = only;
      } else {
        init = this.ownInit(only);
      }
    }
    const ext = webm ? 'webm' : video && !muxed ? 'mp4' : 'm4a';
    return { jobs, init, mode, ext };
  }

  // ---- live planning

  async planLiveDash(mpd, url, date) {
    this.hls.live = true;
    const source = new DashSource(this, mpd, url, date);
    const { video, audio } = source;
    if (!video && !audio) throw fatal('This live stream has no playable video or audio');
    if ([video, audio].some(r => r && !/mp4/i.test(r.mimeType))) throw fatal('This live stream is not MP4-based, so SwiftGet cannot record it');
    this.hls.videoRep = video ? video.id : null;
    this.hls.audioRep = audio ? audio.id : 'none';
    this.hls.quality = (video || audio).label;
    const plan = await this.planLive(source, video && audio ? 'mp4merge' : 'mp4', '');
    if (!video) plan.ext = 'm4a';
    return plan;
  }

  // Common to HLS and DASH: the first list of segments and the init segment.
  async planLive(source, mode, audioCodecs) {
    this.subTracks = []; // a live subtitle playlist only holds the last few lines
    this.source = source;
    this.cursor = new LiveCursor(this.hls.cursor);
    const listed = await source.list(true);
    const fromStart = this.hls.from ? this.hls.from === 'start' : listed.fromStart;
    const { jobs, missed } = this.cursor.take(listed.tracks, { fromStart });
    this.hls.missed = (this.hls.missed || 0) + missed;
    this.listed = listed;
    let init = null;
    if (mode !== 'ts' && mode !== 'tsmerge') {
      const initOf = async track => {
        const s = jobs.find(j => j.track === track) || listed.tracks[track][0];
        return this.initFor(s);
      };
      const inits = {};
      for (const track of Object.keys(listed.tracks)) inits[track] = await initOf(track);
      this.signature = {
        v: inits.v ? codecSignature(inits.v, mode === 'mp4merge' ? 'vide' : null) : null,
        a: inits.a ? codecSignature(inits.a, mode === 'mp4merge' ? 'soun' : null) : null
      };
      const merged = mode === 'mp4merge' ? mergeInits(inits.v, inits.a) : this.ownInit(inits.v || inits.a);
      const r = reserveDuration(merged);
      init = r.init;
      if (this.hls.done) this.signature = this.hls.signature || this.signature;
      else { this.hls.slots = r.slots; this.hls.signature = this.signature; }
    }
    return this.planTs({ jobs, init, mode, ext: mode === 'ts' || mode === 'tsmerge' ? 'ts' : this.hls.sound ? 'm4a' : 'mp4', audioCodecs });
  }

  // Init segments repeat for thousands of segments, so keep them.
  initFor(seg) {
    if (!seg || !seg.map) throw fatal('Stream is missing its initialization segment');
    this.inits = this.inits || new Map();
    const id = `${seg.map.url} ${seg.map.range ? seg.map.range.offset : ''}`;
    if (!this.inits.has(id)) {
      const p = fetchBytes(seg.map.url, seg.map.range, this.netSignal(20000));
      p.catch(() => this.inits.delete(id));
      this.inits.set(id, p);
    }
    return this.inits.get(id);
  }

  netSignal(ms) {
    return AbortSignal.any([this.abort.signal, AbortSignal.timeout(ms)]);
  }

  async fetchMaybeEncrypted(url, range) {
    return fetchBytes(url, range, this.abort.signal);
  }

  // ---- running

  async run() {
    if (this.hls.finish) return this.saveRecorded();
    const plan = this.kind === 'mp4' ? await this.planFile() : this.kind === 'dash' ? await this.planDash() : await this.planHls();
    // Interleave both tracks by time so players can stream the joined file.
    const live = this.hls.live;
    if (!live) plan.jobs.sort((a, b) => a.time - b.time || (a.track === b.track ? 0 : a.track === 'v' ? -1 : 1));
    this.jobs = plan.jobs;
    this.mode = plan.mode;
    if (!this.jobs.length && !live) throw new Error('Stream contains no segments');
    if (this.mode === 'tsmerge') {
      this.ts = new TsJoiner(streamTypeForCodecs(plan.audioCodecs), this.hls.ts || {});
    }
    if (!this.hls.done) delete this.hls.base;
    this.mp4state = { seq: this.hls.seq || 0, base: this.hls.base || null };
    this.scales = plan.init && /^mp4/.test(this.mode) ? trackTimescales(plan.init) : null;

    // The container decides the extension; fix the name before the file is created.
    if (this.direct && !this.direct.diskName) this.direct.path = replaceExt(this.direct.path, plan.ext);
    this.extraPatch.fixExt = plan.ext;
    this.extraPatch.mime = { ts: 'video/mp2t', webm: 'video/webm', m4a: 'audio/mp4' }[plan.ext] || 'video/mp4';

    if (live) this.startLive(plan);
    else if (this.hls.total && this.hls.total !== this.jobs.length && this.hls.done) {
      // The playlist changed since we paused: start over.
      this.hls.done = 0;
      this.hls.written = 0;
    }
    if (this.mode === 'remux') await this.startRemux();
    if (this.mode === 'webm') {
      this.webm = new WebmJoiner(this.hls.webm);
      for (const t of ['v', 'a']) this.jobs.findLast(j => j.track === t).last = true;
    }
    this.hls.total = live ? 0 : this.jobs.length;
    this.hls.joined = ['mp4merge', 'tsmerge', 'webm'].includes(this.mode) || !!plan.joined;

    await this.openWriter();
    let offset = this.hls.done ? this.hls.written : 0;
    await writerCall('truncate', this.id, { size: offset });
    if (!this.hls.done && plan.init) {
      offset = plan.init.length;
      writerWrite(this.id, 0, plan.init);
    }
    this.hls.written = offset;
    this.offset = offset;
    this.writeIdx = live ? 0 : this.hls.done;
    this.next = this.writeIdx;

    if (live) this.report(); // so the queue knows at once that this is a recording
    emit('started', this.id);
    this.report();
    this.startProgress();

    const n = Math.max(1, Math.min(this.connections, 10));
    for (let i = 0; i < n; i++) {
      const p = this.worker().finally(() => this.workers.delete(p));
      this.workers.add(p);
    }
    if (live) {
      await Promise.allSettled([this.follow(), ...this.workers]);
      if (!this.stopped) await this.closeRecording();
      return;
    }
    await Promise.allSettled([...this.workers]);
    if (!this.stopped && this.hls.done === this.hls.total) {
      await this.saveSubtitles();
      if (this.stopped) return;
      this.writeEnding();
      await this.complete(null);
    }
  }

  // The converter keeps the last picture back until the next one arrives. After a pause
  // that picture is only in the segment before, so read that again.
  async startRemux() {
    this.remux = new Remuxer(this.hls.remux);
    if (!this.hls.done || this.hls.live) return;
    for (const track of ['v', 'a']) {
      const n = this.hls.remux.back[track] || 0;
      const jobs = n ? this.jobs.slice(0, this.hls.done).filter(j => j.track === track).slice(-n) : [];
      const list = await Promise.all(jobs.map(async job => ({ data: await this.segment(job), gen: job.gen })));
      if (list.length) this.remux.prime(track, list);
    }
  }

  // What can only be written once everything is there: last picture, length, index.
  writeEnding() {
    let tail = null;
    let patches = [];
    if (this.mode === 'webm') ({ tail, patches } = this.webm.finish(this.offset));
    if (this.mode === 'remux') {
      tail = this.remux.finish();
      patches = this.lengthPatches(Remuxer.seconds(this.remux.state()));
    }
    for (const p of patches) writerWrite(this.id, p.at, p.bytes);
    if (tail && tail.length) writerWrite(this.id, this.offset, tail);
  }

  lengthPatches(seconds) {
    return (this.hls.slots || []).map(s => {
      const b = new Uint8Array(8);
      new DataView(b.buffer).setBigUint64(0, BigInt(Math.round(Math.max(0, seconds) * s.scale)));
      return { at: s.at, bytes: b };
    });
  }

  // ---- live recording
  //
  // follow() re-reads the playlist and appends new jobs; the workers and flush()
  // below are shared with ordinary streams. Nothing here is fatal once data has been
  // written: whatever goes wrong, the recording ends early and is saved.

  startLive(plan) {
    this.clock = new LiveClock(this.hls.clock);
    this.durations = plan.init ? defaultDurations(plan.init) : {};
    this.hls.seconds = this.hls.seconds || 0;
    this.mainTrack = this.listed.tracks.v ? 'v' : 'a';
    this.hls.endReason = null;
    this.idleMs = opts.liveIdleMs || 120000;
    this.lastNew = this.lastOk = this.lastWrite = Date.now();
  }

  async follow() {
    while (!this.stopped && !this.ended) {
      if (this.listed && this.listed.ended) return this.end('The stream ended', true);
      const wait = this.listed ? this.listed.refresh : 3;
      await new Promise(r => { this.nudge = r; setTimeout(r, wait * 1000); });
      if (this.stopped || this.ended) return;
      const now = Date.now();
      try {
        this.listed = await this.source.list(false);
        this.lastOk = now;
        this.goneSince = null;
        const { jobs, missed } = this.cursor.take(this.listed.tracks);
        this.hls.missed += missed;
        if (jobs.length) {
          this.lastNew = now;
          this.jobs.push(...jobs);
          this.wake();
        } else {
          this.listed.refresh = Math.max(1, this.listed.refresh / 2);
          if (now - this.lastNew > this.idleMs) return this.end('The stream stopped', true);
        }
      } catch (e) {
        if (this.stopped || this.ended) return;
        if (e.drm) return this.end('The stream became DRM protected', true);
        this.listed = null;
        if (e.fatal) {
          // The address expired or the stream is over: look it up again from the top.
          this.goneSince = this.goneSince || now;
          if (now - this.goneSince > this.idleMs / 2) return this.end('The stream is no longer available', true);
          await this.source.reopen().catch(() => {});
        } else if (now - this.lastOk > this.idleMs * 5) return this.end('The connection was lost', true);
      }
      if (Date.now() - this.lastWrite > this.idleMs * 5) return this.end('No more video could be recorded', false);
    }
  }

  // drain: also fetch what is already listed. Otherwise only wait briefly for running requests.
  end(reason, drain) {
    if (this.ended || this.stopped) return;
    this.ended = reason;
    if (!drain && this.jobs) {
      this.jobs.length = Math.min(this.jobs.length, this.next || 0);
      setTimeout(() => this.abort.abort(), 5000);
    }
    if (this.nudge) this.nudge();
    this.wake();
  }

  // Returns the segment, or null when it is lost for good; one missing piece never stops a recording.
  async liveSegment(job) {
    if (job.gap) return null;
    const born = Date.now();
    for (let attempt = 1; ; attempt++) {
      try {
        const data = await this.segment(job, this.netSignal(60000));
        if (job.map && !(await this.sameCodec(job))) return null;
        return data;
      } catch (e) {
        if (this.stopped || this.abort.signal.aborted) return null;
        const offline = !(e instanceof HttpError) && !e.fatal;
        const limit = e.fatal ? 3 : offline && !this.ended ? Infinity : 5;
        if (attempt >= limit || Date.now() - born > this.idleMs * 2.5) return null;
        await sleep(Math.min(1000 * attempt, 5000));
      }
    }
  }

  // Ads are often encoded differently and would not play inside this file.
  async sameCodec(job) {
    const init = await this.initFor(job);
    return codecSignature(init, this.mode === 'mp4merge' ? (job.track === 'v' ? 'vide' : 'soun') : null) === this.signature[job.track];
  }

  spans(job, data) {
    const id = this.mode === 'mp4merge' ? (job.track === 'v' ? 1 : 2) : null;
    return Object.entries(timeSpans(data, id, this.durations)).filter(([t]) => this.scales[t])
      .map(([t, s]) => ({ start: s.start / this.scales[t], end: s.end / this.scales[t] }));
  }

  // Where the recording begins: at the first picture, or slightly earlier when a piece
  // of sound overlaps it. Null while a segment needed to tell is still on its way.
  findLiveStart() {
    let picture = null;
    for (const track of [this.mainTrack, 'a']) {
      for (let i = this.writeIdx; i < this.jobs.length; i++) {
        const job = this.jobs[i];
        if (job.track !== track) continue;
        if (!this.results.has(i)) return null;
        const raw = this.results.get(i);
        const spans = raw ? this.spans(job, raw) : [];
        if (!spans.length) continue;
        const start = Math.min(...spans.map(s => s.start));
        if (picture === null) { picture = start; break; }
        if (Math.max(...spans.map(s => s.end)) > picture) return { picture, start: Math.min(picture, start) };
      }
    }
    return picture === null ? { picture: 0, start: 0 } : { picture, start: picture };
  }

  // Sets the timestamps for this job. Returns 'wait' while the start is not known yet,
  // 'skip' for sound from before the first picture.
  placeLive(job, raw) {
    if (!this.scales) return 'write';
    const spans = this.spans(job, raw);
    if (!spans.length) return 'write';
    const end = Math.max(...spans.map(s => s.end));
    if (!this.clock.has(job.gen)) {
      let start = Math.min(...spans.map(s => s.start));
      if (this.clock.empty) {
        const found = this.findLiveStart();
        if (!found) return 'wait';
        start = found.start;
        this.trim = { gen: job.gen, before: found.picture };
      }
      this.clock.begin(job.gen, start);
    }
    if (this.trim && this.trim.gen === job.gen && job.track !== this.mainTrack && end <= this.trim.before) return 'skip';
    const offset = this.clock.offset(job.gen);
    this.mp4state.base = Object.fromEntries(Object.entries(this.scales).map(([id, scale]) => [id, Math.round(offset * scale)]));
    this.clock.wrote(job.gen, job.track, end);
    return 'write';
  }

  flushLive() {
    while (this.results.has(this.writeIdx) && !this.full) {
      const job = this.jobs[this.writeIdx];
      const raw = this.results.get(this.writeIdx);
      if (raw) {
        try {
          const place = this.placeLive(job, raw);
          if (place === 'wait') return;
          if (place === 'write') {
            const data = this.transform(job, raw);
            const len = data.length;
            if (len) writerWrite(this.id, this.offset, data);
            this.offset += len;
            this.hls.done++;
            this.lastWrite = Date.now();
            if (job.track === this.mainTrack) this.hls.seconds += job.duration;
          }
        } catch (e) {
          if (e.drm) this.end('The stream became DRM protected', false);
          this.hls.missed++;
        }
      } else if (!this.abort.signal.aborted) {
        this.hls.missed++;
      }
      this.results.delete(this.writeIdx);
      this.jobs[this.writeIdx++] = null;
      // What a later Resume needs: positions as written, not as fetched.
      const last = { ...((this.hls.cursor || {}).last || {}), [job.track]: { pos: job.pos, next: job.next } };
      Object.assign(this.hls, {
        written: this.offset, seq: this.mp4state.seq, clock: this.clock.state(),
        cursor: { last, epoch: Number(job.gen.split('/')[0]) }
      });
      if (this.ts) this.hls.ts = this.ts.state();
      if (this.remux) this.hls.remux = this.remux.state();
      this.downloaded = this.offset;
      if (this.hls.limitMin && this.hls.seconds >= this.hls.limitMin * 60) {
        this.full = true;
        this.end('Time limit reached', false);
        this.abort.abort();
      }
    }
  }

  /** Stop button: keep what is there and turn it into a finished file. */
  finish(reason) {
    if (!this.hls.live || !this.clock) { // still connecting
      this.fail('Nothing was recorded');
      return;
    }
    this.end(reason, false);
  }

  async closeRecording() {
    this.hls.endReason = this.ended;
    if (!this.hls.done) return this.fail(`${this.ended || 'Stopped'}. Nothing was recorded.`);
    if (this.remux) this.writeEnding();
    else {
      const seconds = this.hls.remux ? Remuxer.seconds(this.hls.remux) : Math.max(0, ...Object.values(this.hls.clock.ends));
      for (const p of this.lengthPatches(seconds)) writerWrite(this.id, p.at, p.bytes);
    }
    await this.complete(null);
  }

  // Saves a paused or interrupted recording without contacting the server.
  async saveRecorded() {
    delete this.hls.finish;
    this.ended = this.hls.endReason || 'Stopped by you';
    await this.openWriter();
    await writerCall('truncate', this.id, { size: this.hls.written });
    emit('started', this.id);
    await this.closeRecording();
  }

  // Subtitles are small: fetched at the end and saved next to the video.
  // A failure here never fails the download itself.
  async saveSubtitles() {
    const sig = this.abort.signal;
    const decode = b => new TextDecoder().decode(b);
    for (const t of this.subTracks || []) {
      if (this.stopped) return;
      try {
        let texts = [];
        if (t.kind === 'hls') {
          const { text, url } = await fetchText(t.url, sig);
          if (/^\uFEFF?WEBVTT/.test(text)) texts = [text];
          else {
            const pl = parsePlaylist(text, url);
            for (const seg of pl.segments || []) texts.push(decode(await fetchBytes(seg.url, seg.range, sig)));
          }
        } else {
          const s = segmentsFor(t.rep, t.duration);
          for (const seg of s.segments) texts.push(decode(await fetchBytes(seg.url, seg.range, sig)));
        }
        const joined = joinVtt(texts);
        const srt = opts.subFormat !== 'vtt';
        if (joined.cues) emit('subtitle', this.id, { lang: t.lang, name: t.name, forced: !!t.forced, ext: srt ? 'srt' : 'vtt', text: srt ? toSrt(joined.list) : joined.text });
      } catch (e) {
        if (this.stopped) return;
        console.warn('Subtitle track skipped:', t.lang || t.name, e.message);
      }
    }
  }

  async key(uri) {
    if (!this.keys.has(uri)) {
      this.keys.set(uri, (async () => {
        const raw = await fetchBytes(uri, null, this.abort.signal);
        return crypto.subtle.importKey('raw', raw, { name: 'AES-CBC' }, false, ['decrypt']);
      })());
      this.keys.get(uri).catch(() => this.keys.delete(uri)); // so a retry asks again
    }
    return this.keys.get(uri);
  }

  async segment(job, signal = this.abort.signal) {
    if (job.ready) { // already fetched while planning
      const data = job.ready;
      job.ready = null;
      return data;
    }
    let data = await fetchBytes(job.url, job.range, signal);
    if (job.whole && data.length !== job.range.length) throw new Error('Connection closed early');
    job.size = data.length;
    await throttle(data.length, this.site);
    if (job.key && job.key.method === 'AES-128') {
      const k = await this.key(job.key.uri);
      data = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-CBC', iv: ivForSegment(job) }, k, data));
    }
    if (this.soundFrom) data = soundFragments(data, this.soundFrom, job.range ? job.range.offset : 0);
    return data;
  }

  // Applied in write order, so it knows the exact output position.
  transform(job, data) {
    switch (this.mode) {
      case 'remux':
        return this.remux.push(job.track, data, job.gen);
      case 'sound':
        return soundPiece(this.sound, job, data, this.writeIdx + 1);
      case 'webm':
        return this.webm.push(job.track, data, this.writeIdx, !!job.last, this.offset);
      case 'mp4':
        return rewriteFragments(data, null, this.offset, job.range ? job.range.offset : 0, this.mp4state);
      case 'mp4merge':
        return rewriteFragments(data, job.track === 'v' ? 1 : 2, this.offset, job.range ? job.range.offset : 0, this.mp4state);
      case 'tsmerge':
        if (job.track === 'v') return this.ts.video(data);
        return looksLikeTs(data) ? this.ts.audioTs(data) : this.ts.packedAudio(data);
      default:
        return data;
    }
  }

  wake() {
    const w = this.waiters;
    this.waiters = [];
    w.forEach(fn => fn());
  }

  async worker() {
    const windowSize = Math.max(4, this.connections * 3);
    while (!this.stopped) {
      if (this.next >= this.jobs.length) {
        if (!this.hls.live || this.ended) return;
        await new Promise(r => this.waiters.push(r)); // for follow() to find more
        continue;
      }
      if (this.next - this.writeIdx >= windowSize && !(this.hls.live && this.clock.empty)) {
        await new Promise(r => this.waiters.push(r));
        continue;
      }
      const i = this.next++;
      if (this.hls.live) {
        const data = await this.liveSegment(this.jobs[i]);
        if (this.stopped) return;
        if (data) this.windowBytes += this.jobs[i].size || data.length;
        this.results.set(i, data);
        this.flushLive();
        this.wake();
        continue;
      }
      let attempts = 0;
      for (;;) {
        try {
          const data = await this.segment(this.jobs[i]);
          this.windowBytes += this.jobs[i].size || data.length;
          this.results.set(i, data);
          this.flush();
          break;
        } catch (e) {
          if (this.stopped) return;
          attempts++;
          if (e.fatal || attempts > opts.retries) {
            this.fail(`Segment ${i + 1}/${this.hls.total}: ${e.message}`, { temporary: !e.fatal });
            this.wake();
            return;
          }
          await sleep(Math.min(1000 * 2 ** (attempts - 1), 15000));
        }
      }
    }
  }

  // Streams rarely start at time zero (Apple's test streams start at 10 s). Find the
  // earliest start over all tracks and subtract it from each, which keeps them in sync.
  // Returns false while the other track's first segment is still on its way.
  findStart() {
    if (!this.scales || this.writeIdx !== 0 || this.mp4state.base) return true;
    const ticks = {};
    for (const track of ['v', 'a']) {
      const i = this.jobs.findIndex(j => j.track === track);
      if (i < 0 || i > 3) continue; // too far ahead to wait for
      if (!this.results.has(i)) return false;
      Object.assign(ticks, firstTimes(this.results.get(i), this.mode === 'mp4merge' ? (track === 'v' ? 1 : 2) : null));
    }
    const starts = Object.entries(ticks).filter(([id]) => this.scales[id]).map(([id, t]) => t / this.scales[id]);
    const start = starts.length ? Math.min(...starts) : 0;
    const base = {};
    for (const [id, scale] of Object.entries(this.scales)) base[id] = Math.round(start * scale);
    this.hls.base = this.mp4state.base = base;
    return true;
  }

  flush() {
    try {
      if (!this.findStart()) return this.wake();
      while (this.results.has(this.writeIdx)) {
        const raw = this.results.get(this.writeIdx);
        this.results.delete(this.writeIdx);
        const data = this.transform(this.jobs[this.writeIdx], raw);
        const len = data.length; // read before the buffer is transferred
        if (len) writerWrite(this.id, this.offset, data);
        this.offset += len;
        this.writeIdx++;
        this.hls.done = this.webm ? this.webm.safe : this.writeIdx;
        this.hls.written = this.offset;
        this.hls.seq = this.mp4state.seq;
        if (this.ts) this.hls.ts = this.ts.state();
        if (this.remux) this.hls.remux = this.remux.state();
        if (this.webm) this.hls.webm = this.webm.state();
        this.downloaded = this.offset;
      }
    } catch (e) {
      this.fail(e.message || String(e));
    }
    this.wake();
  }

  async pause() {
    this.stopped = true;
    this.abort.abort();
    this.wake();
    if (this.nudge) this.nudge();
    await Promise.allSettled([...this.workers]);
    this.stopTimer();
    await writerCall('close', this.id).catch(() => {});
    tasks.delete(this.id);
    return { downloaded: this.hls.written, speed: 0, eta: null, hls: { ...this.hls } };
  }
}

// ---------------------------------------------------------------- live playlists
// list() returns { tracks: { v, a }, ended, refresh (s), fromStart } for LiveCursor.

class HlsSource {
  constructor(task, found) {
    this.task = task;
    this.found = found;
    this.hasAudio = !!found.audioPl;
  }

  async list(first) {
    const t = this.task;
    if (!first) {
      const get = async at => { const r = await fetchText(at, t.netSignal(15000)); return parsePlaylist(r.text, r.url); };
      const [pl, audioPl] = await Promise.all([get(this.found.videoAt), this.hasAudio ? get(this.found.audioAt) : null]);
      if (pl.type !== 'media') throw new Error('Unexpected playlist');
      t.checkKeys(pl, audioPl);
      Object.assign(this.found, { pl, audioPl });
    }
    const { pl, audioPl } = this.found;
    const map = p => p.segments.map(s => ({ ...s, pos: s.seq, next: s.seq + 1, step: 1, gen: s.disc }));
    return {
      tracks: { v: map(pl), ...(audioPl ? { a: map(audioPl) } : {}) },
      ended: !pl.live && (!audioPl || !audioPl.live),
      refresh: Math.min(15, Math.max(1, pl.target || 4)),
      fromStart: pl.fromStart
    };
  }

  async reopen() {
    this.found = await this.task.resolveHls();
  }
}

class DashSource {
  constructor(task, mpd, url, date) {
    Object.assign(this, { task, mpd, url });
    this.skew = 0;
    this.sync(date);
    const h = task.hls;
    const muxed = h.sound && !mpd.audios.length;
    this.video = h.sound && !muxed ? null : this.pick(mpd.videos, h.videoRep);
    this.audio = h.audioRep === 'none' && !h.sound ? null : this.pick(mpd.audios, h.audioRep);
  }

  // Segment names can depend on the time of day, so follow the server's clock, not ours.
  sync(date) {
    if (date && Math.abs(date - Date.now() / 1000) > 2) this.skew = date - Date.now() / 1000;
  }

  // The same quality in another period: same id, else the closest bandwidth.
  pick(list, id, like) {
    const mp4 = list.filter(r => /mp4/i.test(r.mimeType));
    const from = mp4.length ? mp4 : list;
    const same = from.find(r => r.id === id);
    if (same || !like) return same || from[0] || null;
    return [...from].sort((a, b) => Math.abs(a.bandwidth - like.bandwidth) - Math.abs(b.bandwidth - like.bandwidth))[0] || null;
  }

  async list(first) {
    if (!first) await this.load(this.task.netSignal(15000));
    const { mpd } = this;
    const now = Date.now() / 1000 + this.skew;
    const tracks = {};
    for (const [track, like, key] of [['v', this.video, 'videos'], ['a', this.audio, 'audios']]) {
      if (!like) continue;
      tracks[track] = [];
      for (const p of mpd.periods) {
        const rep = this.pick(p[key], like.id, like);
        if (!rep) continue;
        const { init, segments } = mpd.live ? liveSegments(rep, p, mpd, now) : segmentsFor(rep, p.duration);
        for (const s of segments) {
          const at = p.start + s.time;
          const duration = s.duration || 1;
          tracks[track].push({ url: s.url, range: s.range, map: init, duration, at, pos: at, next: at + duration, step: duration, gen: p.id });
        }
      }
    }
    const step = (tracks.v || tracks.a).at(-1);
    return {
      tracks, ended: !mpd.live, fromStart: false,
      refresh: Math.min(15, Math.max(1, mpd.refresh || 0, (step && step.duration) || 2))
    };
  }

  async load(signal) {
    const r = await fetchText(this.url, signal);
    const mpd = parseMpd(r.text, r.url);
    if (mpd.drm) throw new DrmError();
    this.sync(r.date);
    this.mpd = mpd;
  }

  async reopen() {
    this.url = this.task.url;
  }
}

// ---------------------------------------------------------------- probe

async function probe(url, type) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 20000);
  try {
    const looksHls = type === 'hls' || /\.m3u8(\?|#|$)/i.test(url);
    const looksDash = type === 'dash' || /\.mpd(\?|#|$)/i.test(url);
    const resp = await fetch(url, fetchOpts(ctrl.signal, looksHls || looksDash ? {} : { Range: 'bytes=0-' }));
    if (!resp.ok) return { error: `Server responded ${resp.status}`, status: resp.status };
    const h = resp.headers;
    const ct = (h.get('content-type') || '').split(';')[0].toLowerCase();
    if (looksDash || ct.includes('dash+xml')) {
      const mpd = parseMpd(await resp.text(), resp.url || url);
      const slim = r => ({ id: r.id, label: r.label, bandwidth: r.bandwidth, height: r.height, codecs: r.codecs, mimeType: r.mimeType, lang: r.lang });
      return { dash: true, drm: mpd.drm, live: mpd.live, window: mpd.window || 0, duration: mpd.duration, videos: mpd.videos.map(slim), audios: mpd.audios.map(slim), subtitles: mpd.subs.map(r => ({ id: r.id, lang: r.lang, name: r.name, isDefault: r.isDefault, forced: r.forced })) };
    }
    if (looksHls || ct.includes('mpegurl')) {
      const pl = parsePlaylist(await resp.text(), resp.url || url);
      if (pl.type === 'master') {
        return {
          hls: true, master: true,
          variants: pl.variants.map(v => ({ ...v, label: describeVariant(v) })),
          audio: pl.audio,
          subtitles: pl.subtitles
        };
      }
      const drm = pl.segments.some(s => s.key && (s.key.method !== 'AES-128' || (s.key.format && s.key.format !== 'identity')));
      return { hls: true, master: false, duration: pl.duration, live: pl.live, fromStart: pl.fromStart, segments: pl.segments.length, hasMap: pl.hasMap, drm };
    }
    let size = null, resumable = false;
    const encoded = (h.get('content-encoding') || 'identity').toLowerCase() !== 'identity';
    if (resp.status === 206) {
      const m = /\/(\d+)\s*$/.exec(h.get('content-range') || '');
      if (m) { size = Number(m[1]); resumable = !encoded; }
    } else if (!encoded) {
      size = Number(h.get('content-length')) || null;
    }
    ctrl.abort();
    return {
      size, resumable, mime: ct, finalUrl: resp.url || url,
      filename: parseContentDisposition(h.get('content-disposition'))
    };
  } catch (e) {
    return { error: e.name === 'AbortError' ? 'Timed out' : e.message };
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------- same file?
// Before continuing from another address: same length, and the same bytes in the
// first and last parts we already have.

async function sameFile({ id, url, size, segments, direct }) {
  const file = await writerCall('file', id, { direct });
  const read = async (at, n) => new Uint8Array(await file.slice(at, at + n).arrayBuffer());
  return compareWith({ url, size, segments, read, signal: AbortSignal.timeout(30000) });
}

async function compareWith({ url, size, segments, read, signal }) {
  if (!size) return { same: false, why: 'The size of the file is not known' };
  const have = segments.filter(s => s.pos > 0);
  if (!have.length) have.push({ start: 0, pos: 0 }); // nothing yet: only the size can be compared
  for (const s of new Set([have[0], have[have.length - 1]])) {
    const n = Math.max(1, Math.min(s.pos, 65536));
    const r = await fetch(url, fetchOpts(signal, { Range: `bytes=${s.start}-${s.start + n - 1}` }));
    if (!r.ok) throw new HttpError(r.status, r.statusText);
    if (r.status !== 206) { r.body.cancel().catch(() => {}); return { same: false, why: 'The new link cannot be continued part-way' }; }
    const m = /\/(\d+)\s*$/.exec(r.headers.get('content-range') || '');
    if (!m || Number(m[1]) !== size) { r.body.cancel().catch(() => {}); return { same: false, why: 'The new link has a file of another size' }; }
    const theirs = new Uint8Array(await r.arrayBuffer());
    if (!s.pos) continue;
    const ours = await read(s.start, n);
    if (ours.length !== theirs.length || ours.some((x, i) => x !== theirs[i])) return { same: false, why: 'The new link has a different file' };
  }
  return { same: true };
}

// ---------------------------------------------------------------- sniff
// Reads only the first bytes of a response to recognise HLS/DASH playlists
// that the server labels with a misleading or missing content type.

async function sniff(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const r = await fetch(url, fetchOpts(ctrl.signal, { Range: 'bytes=0-2047' }));
    if (!r.ok) return { kind: null, why: `HTTP ${r.status}` };
    const reader = r.body.getReader();
    let got = new Uint8Array(0);
    while (got.length < 2048) {
      const { done, value } = await reader.read();
      if (done) break;
      const n = new Uint8Array(got.length + value.length);
      n.set(got); n.set(value, got.length);
      got = n;
    }
    reader.cancel().catch(() => {});
    const head = new TextDecoder().decode(got.subarray(0, 2048)).replace(/^﻿/, '').trimStart();
    if (head.startsWith('#EXTM3U')) return { kind: 'hls' };
    if (/^(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*)*<MPD[\s>]/.test(head)) return { kind: 'dash' };
    return { kind: null, why: 'content is not a playlist' };
  } catch (e) {
    return { kind: null, why: e.name === 'AbortError' ? 'timed out' : e.message };
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------- commands

async function startTask(rec, o) {
  if (o) opts = { ...opts, ...o };
  const old = tasks.get(rec.id);
  if (old && !old.pausing) return;
  if (old) {
    // Resumed while the pause was still finishing: continue from where that ends.
    Object.assign(rec, await old.pausing);
    if (tasks.has(rec.id)) return;
  }
  const task = rec.type !== 'http' ? new StreamTask(rec) : new HttpTask(rec);
  tasks.set(rec.id, task);
  try {
    await task.run();
  } catch (e) {
    if (task.stopped && !task.failed) return;
    // A server that does not answer or is busy may do so later; everything else needs the user.
    const temporary = !e.fatal && (e instanceof HttpError || (e instanceof TypeError && /fetch|network/i.test(e.message)) || e.name === 'TimeoutError');
    task.fail(e.name === 'AbortError' ? 'Aborted' : (e.message || String(e)), { temporary, ...(e.rejected ? { rejected: true } : {}) });
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.target !== 'engine') return;
  (async () => {
    switch (msg.cmd) {
      case 'start':
        startTask(msg.rec, msg.opts);
        return { ok: true };
      case 'pause': {
        const t = tasks.get(msg.id);
        if (!t) return { ok: true };
        t.pausing = t.pausing || t.pause().then(state => ({ ...state, ...t.disk }));
        return { ok: true, state: await t.pausing };
      }
      case 'finish': {
        const t = tasks.get(msg.id);
        if (t && t.finish) t.finish('Stopped by you');
        return { ok: !!t };
      }
      case 'cancel': {
        const t = tasks.get(msg.id);
        if (t) await t.pause();
        await writerCall('delete', msg.id, { direct: msg.direct || null }).catch(() => {});
        return { ok: true };
      }
      case 'discard':
        await writerCall('delete', msg.id, { direct: msg.direct || null }).catch(() => {});
        return { ok: true };
      case 'cleanup': {
        const url = blobUrls.get(msg.id) || msg.blobUrl;
        if (url) URL.revokeObjectURL(url);
        blobUrls.delete(msg.id);
        await writerCall('delete', msg.id).catch(() => {});
        return { ok: true };
      }
      case 'probe':
        return probe(msg.url, msg.type);
      case 'sameFile':
        return sameFile(msg);
      case 'sniff':
        return sniff(msg.url);
      case 'chime':
        return { state: await chime() };
      case 'saveText':
        return writerCall('saveText', 'txt-' + Math.random().toString(36).slice(2), { direct: msg.direct, text: msg.text });
      case 'settings':
        opts = { ...opts, ...msg.opts };
        return { ok: true };
      case 'status':
        return { active: [...tasks.keys()] };
      default:
        return { error: 'unknown command' };
    }
  })().then(sendResponse, e => sendResponse({ error: e.message }));
  return true;
});
