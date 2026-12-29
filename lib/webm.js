// WebM (VP8/VP9/AV1 + Opus/Vorbis): joins a picture stream and a sound stream into one
// file, block by block in time order, and writes an index so that players can seek.
import { DrmError, concat } from './mp4.js';

const ID = {
  EBML: 0x1a45dfa3, Segment: 0x18538067, SeekHead: 0x114d9b74, Seek: 0x4dbb, SeekID: 0x53ab, SeekPosition: 0x53ac,
  Info: 0x1549a966, TimestampScale: 0x2ad7b1, Duration: 0x4489, MuxingApp: 0x4d80, WritingApp: 0x5741,
  Tracks: 0x1654ae6b, TrackEntry: 0xae, TrackNumber: 0xd7, TrackUID: 0x73c5, TrackType: 0x83, ContentEncodings: 0x6d80, ContentEncryption: 0x5035,
  Cluster: 0x1f43b675, Timestamp: 0xe7, SimpleBlock: 0xa3, BlockGroup: 0xa0, Block: 0xa1, ReferenceBlock: 0xfb,
  Cues: 0x1c53bb6b, CuePoint: 0xbb, CueTime: 0xb3, CueTrackPositions: 0xb7, CueTrack: 0xf7, CueClusterPosition: 0xf1
};
const TOP = new Set([ID.Segment, ID.SeekHead, ID.Info, ID.Tracks, ID.Cluster, ID.Cues, 0x1254c367, 0x1043a770, 0x1941a469]);
const MAX_CUES = 1500;

// ---------------------------------------------------------------- reading

function vint(u8, p, keepMarker) {
  const b = u8[p];
  if (!b) return null;
  let len = 1;
  while (!(b & (0x80 >> (len - 1)))) len++;
  if (p + len > u8.length) return null;
  let v = keepMarker ? b : b & (0xff >> len);
  let ones = (b & (0xff >> len)) === (0xff >> len);
  for (let i = 1; i < len; i++) { v = v * 256 + u8[p + i]; if (u8[p + i] !== 0xff) ones = false; }
  return { v, len, unknown: ones && !keepMarker };
}

/** Elements in a range. One without a known size ends where the next top-level element begins. */
export function elements(u8, start = 0, end = u8.length) {
  const out = [];
  let p = start;
  while (p < end) {
    const id = vint(u8, p, true);
    const size = id && vint(u8, p + id.len, false);
    if (!size) break;
    const from = p + id.len + size.len;
    let to = from + size.v;
    if (size.unknown) {
      to = end;
      if (id.v !== ID.Segment) {
        for (let q = from; q < end;) {
          const i = vint(u8, q, true), s = i && vint(u8, q + i.len, false);
          if (!s) break;
          if (TOP.has(i.v)) { to = q; break; }
          q += i.len + s.len + s.v;
        }
      }
    }
    out.push({ id: id.v, start: p, from, to: Math.min(to, end), cut: to > end });
    p = to;
  }
  return out;
}

const uint = (u8, e) => { let v = 0; for (let i = e.from; i < e.to; i++) v = v * 256 + u8[i]; return v; };
const find = (u8, parent, id) => elements(u8, parent.from, parent.to).find(e => e.id === id);

/** The part of a stream before its first picture or sound. */
export function readInit(u8) {
  const top = elements(u8);
  const head = top.find(e => e.id === ID.EBML), seg = top.find(e => e.id === ID.Segment);
  if (!head || !seg) throw new Error('Not a WebM stream');
  const kids = elements(u8, seg.from, u8.length);
  const info = kids.find(e => e.id === ID.Info), tracks = kids.find(e => e.id === ID.Tracks);
  if (!tracks) throw new Error('WebM stream has no track list');
  const scale = info && find(u8, info, ID.TimestampScale);
  return {
    header: u8.slice(head.start, head.to),
    segmentStart: seg.from,
    scale: scale ? uint(u8, scale) : 1000000,
    tracks: elements(u8, tracks.from, tracks.to).filter(e => e.id === ID.TrackEntry).map(e => {
      const parts = elements(u8, e.from, e.to);
      const enc = parts.find(x => x.id === ID.ContentEncodings);
      if (enc && elements(u8, enc.from, enc.to).some(c => find(u8, c, ID.ContentEncryption))) throw new DrmError();
      return {
        number: uint(u8, parts.find(x => x.id === ID.TrackNumber)), type: uint(u8, parts.find(x => x.id === ID.TrackType)),
        rest: concat(parts.filter(x => x.id !== ID.TrackNumber && x.id !== ID.TrackUID).map(x => u8.slice(x.start, x.to)))
      };
    })
  };
}

/** Index (Cues) -> byte ranges of the clusters: [{ offset, length, time }]; the last one is open-ended. */
export function parseCues(u8, segmentStart, scale = 1000000) {
  const cues = elements(u8).find(e => e.id === ID.Cues);
  if (!cues) throw new Error('No WebM index (Cues) found');
  const at = new Map();
  for (const c of elements(u8, cues.from, cues.to)) {
    if (c.id !== ID.CuePoint) continue;
    const time = find(u8, c, ID.CueTime), pos = find(u8, c, ID.CueTrackPositions), cluster = pos && find(u8, pos, ID.CueClusterPosition);
    if (!time || !cluster) continue;
    const offset = segmentStart + uint(u8, cluster);
    if (!at.has(offset)) at.set(offset, (uint(u8, time) * scale) / 1e9);
  }
  const list = [...at].sort((a, b) => a[0] - b[0]);
  if (!list.length) throw new Error('The WebM index is empty');
  return list.map(([offset, time], i) => ({ offset, length: list[i + 1] ? list[i + 1][0] - offset : Infinity, time }));
}

/** Blocks of the clusters in a segment: [{ time (ms), key, group, data }] for one track. */
export function readBlocks(u8, track, scale) {
  const out = [];
  const add = (e, base, group) => {
    const n = vint(u8, e.from, false);
    if (!n || n.v !== track || e.cut) return;
    const p = e.from + n.len;
    const rel = (u8[p] << 24 >> 16) | u8[p + 1];
    out.push({
      time: Math.round(((base + rel) * scale) / 1e6),
      key: group ? !find(u8, group, ID.ReferenceBlock) : (u8[p + 2] & 0x80) !== 0,
      flags: u8[p + 2], data: u8.subarray(p + 3, e.to),
      extra: group ? concat(elements(u8, group.from, group.to).filter(x => x.id !== ID.Block).map(x => u8.slice(x.start, x.to))) : null
    });
  };
  const scan = list => {
    for (const c of list) {
      if (c.id === ID.Segment) scan(elements(u8, c.from, c.to));
      if (c.id !== ID.Cluster) continue;
      const kids = elements(u8, c.from, c.to);
      const ts = kids.find(e => e.id === ID.Timestamp);
      const base = ts ? uint(u8, ts) : 0;
      for (const e of kids) {
        if (e.id === ID.SimpleBlock) add(e, base, null);
        else if (e.id === ID.BlockGroup) { const b = find(u8, e, ID.Block); if (b) add(b, base, e); }
      }
    }
  };
  scan(elements(u8));
  return out;
}

// ---------------------------------------------------------------- writing

function idBytes(id) {
  const out = [];
  for (let v = id; v > 0; v = Math.floor(v / 256)) out.unshift(v % 256);
  return out;
}
const num = (v, n = 8) => { const out = new Uint8Array(n); for (let i = n - 1; i >= 0; i--) { out[i] = v % 256; v = Math.floor(v / 256); } return out; };
const size8 = v => { const b = num(v); b[0] = 0x01; return b; };
const small = v => num(v, v < 256 ? 1 : v < 65536 ? 2 : v < 0x1000000 ? 3 : v < 0x100000000 ? 4 : 8);
function el(id, ...payload) {
  const n = payload.reduce((s, p) => s + p.length, 0);
  const size = n < 127 ? Uint8Array.of(0x80 | n) : n < 16383 ? Uint8Array.of(0x40 | (n >> 8), n & 255)
    : n < 0xfffffff ? Uint8Array.of(0x10 | (n >> 24), (n >> 16) & 255, (n >> 8) & 255, n & 255) : size8(n);
  return concat([Uint8Array.from(idBytes(id)), size, ...payload]);
}
const text = s => new TextEncoder().encode(s);
const float = v => { const b = new Uint8Array(8); new DataView(b.buffer).setFloat64(0, v); return b; };

/** Header of the joined file, plus the places that are filled in at the end. */
export function joinInits(video, audio) {
  const v = readInit(video), a = readInit(audio);
  const vt = v.tracks.find(t => t.type === 1), at = a.tracks.find(t => t.type === 2);
  if (!vt || !at) throw new Error('Could not find the video or audio track');
  const seek = (id, pos) => el(ID.Seek, el(ID.SeekID, Uint8Array.from(idBytes(id))), el(ID.SeekPosition, num(pos)));
  const info = el(ID.Info, el(ID.TimestampScale, small(1000000)), el(ID.Duration, float(0)), el(ID.MuxingApp, text('SwiftGet')), el(ID.WritingApp, text('SwiftGet')));
  const entry = (n, t) => el(ID.TrackEntry, el(ID.TrackNumber, num(n, 1)), el(ID.TrackUID, num(n, 1)), t.rest);
  const tracks = el(ID.Tracks, entry(1, vt), entry(2, at));
  const seekHead = (i, t, c) => el(ID.SeekHead, seek(ID.Info, i), seek(ID.Tracks, t), seek(ID.Cues, c));
  const n = seekHead(0, 0, 0).length;
  const head = concat([v.header, Uint8Array.from(idBytes(ID.Segment)), size8(2 ** 56 - 1)]);
  const init = concat([head, seekHead(n, n + info.length, 0), info, tracks]);
  init.fill(0xff, head.length - 7, head.length); // "unknown size" until it is known
  return {
    init,
    state: {
      video: { number: vt.number, scale: v.scale }, audio: { number: at.number, scale: a.scale },
      start: head.length, sizeAt: head.length - 8, cuesAt: head.length + n - 8, durationAt: head.length + n + 4 + sizeLen(info) + 7 + 3,
      base: null, last: { v: -1, a: -1 }, step: { v: 40, a: 20 }, cues: [], every: 1, seen: 0
    }
  };
}
const sizeLen = e => vint(e, 4, false).len;

/**
 * push() takes segments of both tracks in download order and returns what can be
 * written. Blocks wait until the other track has caught up. `safe` is the first job
 * a later resume has to fetch again.
 */
export class WebmJoiner {
  constructor(state) {
    this.s = structuredClone(state);
    this.queue = { v: [], a: [] };
    this.done = { v: false, a: false };
    this.safe = 0;
  }

  state() { return structuredClone(this.s); }

  push(track, u8, job, isLast, outPos) {
    const src = track === 'v' ? this.s.video : this.s.audio;
    for (const b of readBlocks(u8, src.number, src.scale)) {
      if (b.time <= this.s.last[track]) continue; // written before the pause
      b.job = job;
      this.queue[track].push(b);
    }
    if (isLast) this.done[track] = true;
    const out = this.drain(outPos);
    const waiting = ['v', 'a'].filter(t => this.queue[t].length).map(t => this.queue[t][0].job);
    this.safe = Math.min(job + 1, ...waiting);
    return out;
  }

  drain(outPos) {
    const { v, a } = this.queue;
    const { s } = this;
    const parts = [];
    let cluster = null, pos = outPos, vi = 0, ai = 0;
    const flush = () => {
      if (!cluster) return;
      const c = el(ID.Cluster, el(ID.Timestamp, small(cluster.time)), ...cluster.blocks);
      if (cluster.key && s.seen++ % s.every === 0) s.cues.push([cluster.time, pos - s.start]);
      // A very long video: keep every second entry.
      if (s.cues.length > MAX_CUES) { s.cues = s.cues.filter((_, i) => i % 2 === 0); s.every *= 2; }
      parts.push(c);
      pos += c.length;
      cluster = null;
    };
    for (;;) {
      const x = v[vi], y = a[ai];
      if ((!x && !this.done.v) || (!y && !this.done.a) || (!x && !y)) break;
      const video = !!x && (!y || x.time <= y.time);
      const b = video ? x : y;
      if (s.base === null) s.base = Math.min(...[x, y].filter(Boolean).map(z => z.time));
      const track = video ? 'v' : 'a';
      const time = b.time - s.base;
      if (!cluster || (video && b.key) || time - cluster.time > 5000) {
        flush();
        cluster = { time, key: video && b.key, blocks: [] };
      }
      const rel = time - cluster.time;
      const head = Uint8Array.of(video ? 0x81 : 0x82, (rel >> 8) & 255, rel & 255, b.extra ? b.flags & 0x0e : (b.flags & 0x0f) | (b.key ? 0x80 : 0));
      cluster.blocks.push(b.extra ? el(ID.BlockGroup, el(ID.Block, head, b.data), b.extra) : el(ID.SimpleBlock, head, b.data));
      if (s.last[track] >= 0 && b.time > s.last[track]) s.step[track] = Math.min(1000, b.time - s.last[track]);
      s.last[track] = b.time;
      if (video) vi++; else ai++;
    }
    flush();
    this.queue.v = v.slice(vi);
    this.queue.a = a.slice(ai);
    return concat(parts);
  }

  /** The index for the end of the file and what to fill in at the start: { tail, patches }. */
  finish(outPos) {
    const { s } = this;
    const tail = s.cues.length ? el(ID.Cues, ...s.cues.map(([time, at]) => el(ID.CuePoint, el(ID.CueTime, small(time)),
      el(ID.CueTrackPositions, el(ID.CueTrack, num(1, 1)), el(ID.CueClusterPosition, small(at)))))) : new Uint8Array(0);
    return {
      tail,
      patches: [
        { at: s.sizeAt, bytes: size8(outPos + tail.length - s.start) },
        { at: s.cuesAt, bytes: num(outPos - s.start) },
        { at: s.durationAt, bytes: float(this.seconds() * 1000) }
      ]
    };
  }

  seconds() {
    const { last, step, base } = this.s;
    return Math.max(...['v', 'a'].map(t => last[t] + step[t])) / 1000 - (base || 0) / 1000;
  }
}
