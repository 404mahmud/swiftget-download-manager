// Tiny fragmented-MP4 toolkit: joins a video-only and an audio-only fMP4 stream
// into one file with two tracks, fragment by fragment, with no re-encoding.

export class DrmError extends Error {
  constructor(msg = 'This stream is DRM protected (encrypted with a license system) and cannot be downloaded') {
    super(msg);
    this.fatal = true;
    this.drm = true;
  }
}

function fourcc(u8, p) {
  return String.fromCharCode(u8[p], u8[p + 1], u8[p + 2], u8[p + 3]);
}

function view(u8) {
  return new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
}

export function readBoxes(u8, start = 0, end = u8.length) {
  const dv = view(u8);
  const out = [];
  let p = start;
  while (p + 8 <= end) {
    let size = dv.getUint32(p);
    const type = fourcc(u8, p + 4);
    let header = 8;
    if (size === 1) {
      if (p + 16 > end) break;
      size = Number(dv.getBigUint64(p + 8));
      header = 16;
    } else if (size === 0) {
      size = end - p;
    }
    if (size < header || p + size > end) break;
    out.push({ type, start: p, size, header, end: p + size });
    p += size;
  }
  return out;
}

function kids(u8, box, skip = 0) {
  return readBoxes(u8, box.start + box.header + skip, box.end);
}

function findPath(u8, box, path) {
  let cur = box;
  for (const t of path) {
    cur = kids(u8, cur, t === 'stsd' ? 0 : 0).find(b => b.type === t);
    if (!cur) return null;
  }
  return cur;
}

export function concat(parts) {
  const len = parts.reduce((s, p) => s + p.length, 0);
  const out = new Uint8Array(len);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

export function makeBox(type, ...payload) {
  const body = concat(payload);
  const out = new Uint8Array(8 + body.length);
  view(out).setUint32(0, out.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(body, 8);
  return out;
}

function sampleEntryType(u8, trak) {
  const stsd = findPath(u8, trak, ['mdia', 'minf', 'stbl', 'stsd']);
  if (!stsd) return '';
  // stsd: full box header (4) + entry_count (4), then the first sample entry.
  const first = stsd.start + stsd.header + 8;
  return first + 8 <= stsd.end ? fourcc(u8, first + 4) : '';
}

function handlerType(u8, trak) {
  const hdlr = findPath(u8, trak, ['mdia', 'hdlr']);
  return hdlr ? fourcc(u8, hdlr.start + hdlr.header + 8) : '';
}

/** Splits an init segment and returns { ftyp, moov, traks, drm } (box records point into u8). */
export function inspectInit(u8) {
  const top = readBoxes(u8);
  const ftyp = top.find(b => b.type === 'ftyp');
  const moov = top.find(b => b.type === 'moov');
  if (!moov) throw new Error('Stream initialization segment has no moov box');
  const moovKids = kids(u8, moov);
  const traks = moovKids.filter(b => b.type === 'trak').map(t => ({
    box: t, handler: handlerType(u8, t), entry: sampleEntryType(u8, t)
  }));
  const drm = moovKids.some(b => b.type === 'pssh') || traks.some(t => t.entry === 'encv' || t.entry === 'enca');
  return { ftyp, moov, moovKids, traks, drm };
}

function setTkhdId(trakBytes, id) {
  const tkhd = readBoxes(trakBytes, 8).find(b => b.type === 'tkhd');
  const version = trakBytes[tkhd.start + 8];
  view(trakBytes).setUint32(tkhd.start + 12 + (version === 1 ? 16 : 8), id);
}

/** Keeps only ftyp + moov of a single-track init segment (drops sidx etc.). */
export function cleanInit(u8) {
  const info = inspectInit(u8);
  if (info.drm) throw new DrmError();
  return concat([info.ftyp ? u8.slice(info.ftyp.start, info.ftyp.end) : new Uint8Array(0), u8.slice(info.moov.start, info.moov.end)]);
}

/** Builds one init segment holding the video track (id 1) and the audio track (id 2). */
export function mergeInits(videoInit, audioInit) {
  const v = inspectInit(videoInit);
  const a = inspectInit(audioInit);
  if (v.drm || a.drm) throw new DrmError();
  const vt = v.traks.find(t => t.handler === 'vide') || v.traks[0];
  const at = a.traks.find(t => t.handler === 'soun') || a.traks[0];
  if (!vt || !at) throw new Error('Could not find the video or audio track');

  const mvhdBox = v.moovKids.find(b => b.type === 'mvhd');
  const mvhd = videoInit.slice(mvhdBox.start, mvhdBox.end);
  view(mvhd).setUint32(mvhd.length - 4, 3); // next_track_ID

  const vtrak = videoInit.slice(vt.box.start, vt.box.end);
  const atrak = audioInit.slice(at.box.start, at.box.end);
  setTkhdId(vtrak, 1);
  setTkhdId(atrak, 2);

  const trexFor = (u8, info, newId) => {
    const mvex = info.moovKids.find(b => b.type === 'mvex');
    const trex = mvex && kids(u8, mvex).find(b => b.type === 'trex');
    let out;
    if (trex) out = u8.slice(trex.start, trex.end);
    else {
      out = new Uint8Array(32);
      view(out).setUint32(0, 32);
      out.set([116, 114, 101, 120], 4); // 'trex'
      view(out).setUint32(20, 1);       // default_sample_description_index
    }
    view(out).setUint32(12, newId);
    return out;
  };
  const vmvex = v.moovKids.find(b => b.type === 'mvex');
  const mehd = vmvex && kids(videoInit, vmvex).find(b => b.type === 'mehd');
  const mvex = makeBox('mvex',
    mehd ? videoInit.slice(mehd.start, mehd.end) : new Uint8Array(0),
    trexFor(videoInit, v, 1),
    trexFor(audioInit, a, 2));

  const moov = makeBox('moov', mvhd, vtrak, atrak, mvex);
  const ftyp = v.ftyp ? videoInit.slice(v.ftyp.start, v.ftyp.end) : new Uint8Array(0);
  return concat([ftyp, moov]);
}

/**
 * Returns only the moof+mdat boxes of a media segment, with every traf's
 * track_ID set to `trackId` (null keeps it) and absolute base offsets fixed
 * for the new position `outPos` in the output file.
 *   srcOffset: where `u8` started in its original file (for byte-range segments)
 *   state: { seq, base } running fragment sequence number, and per output track
 *          the start time (in ticks) to subtract so the file begins at zero
 */
export function rewriteFragments(u8, trackId, outPos, srcOffset, state) {
  const parts = [];
  let pos = outPos;
  for (const b of readBoxes(u8)) {
    if (b.type === 'moof') {
      const m = u8.slice(b.start, b.end);
      patchMoof(m, trackId, pos, srcOffset + b.start, state);
      parts.push(m);
      pos += m.length;
    } else if (b.type === 'mdat') {
      parts.push(u8.subarray(b.start, b.end));
      pos += b.size;
    }
  }
  return concat(parts);
}

function patchMoof(m, trackId, outMoofPos, srcMoofPos, state) {
  const dv = view(m);
  for (const b of readBoxes(m, 8)) {
    if (b.type === 'mfhd') {
      state.seq = (state.seq || 0) + 1;
      dv.setUint32(b.start + 12, state.seq);
    } else if (b.type === 'traf') {
      let id = trackId;
      for (const t of readBoxes(m, b.start + b.header, b.end)) {
        if (t.type === 'senc') throw new DrmError();
        if (t.type === 'tfdt') {
          const base = (state.base && state.base[id]) || 0;
          if (base) writeTfdt(m, t, Math.max(0, readTfdt(m, t) - base));
          continue;
        }
        if (t.type !== 'tfhd') continue;
        id = trackId !== null ? trackId : dv.getUint32(t.start + 12);
        const flags = (m[t.start + 9] << 16) | (m[t.start + 10] << 8) | m[t.start + 11];
        if (trackId !== null) dv.setUint32(t.start + 12, trackId);
        if (flags & 0x1) {
          const orig = dv.getBigUint64(t.start + 16);
          dv.setBigUint64(t.start + 16, BigInt(outMoofPos) + (orig - BigInt(srcMoofPos)));
        }
      }
    }
  }
}

function readTfdt(u8, t) {
  const dv = view(u8);
  return u8[t.start + 8] === 1 ? Number(dv.getBigUint64(t.start + 12)) : dv.getUint32(t.start + 12);
}

function writeTfdt(u8, t, value) {
  const dv = view(u8);
  if (u8[t.start + 8] === 1) dv.setBigUint64(t.start + 12, BigInt(value));
  else dv.setUint32(t.start + 12, value);
}

/** Track id -> timescale, from an init segment. */
export function trackTimescales(init) {
  const out = {};
  for (const { box } of inspectInit(init).traks) {
    const parts = readBoxes(init, box.start + box.header, box.end);
    const tkhd = parts.find(b => b.type === 'tkhd');
    const mdia = parts.find(b => b.type === 'mdia');
    const mdhd = mdia && readBoxes(init, mdia.start + mdia.header, mdia.end).find(b => b.type === 'mdhd');
    if (!tkhd || !mdhd) continue;
    const at = b => b.start + 12 + (init[b.start + 8] === 1 ? 16 : 8);
    out[view(init).getUint32(at(tkhd))] = view(init).getUint32(at(mdhd));
  }
  return out;
}

/** Track id -> decode time (ticks) of the first fragment in a media segment. */
export function firstTimes(u8, trackId) {
  const out = {};
  const moof = readBoxes(u8).find(b => b.type === 'moof');
  if (!moof) return out;
  for (const traf of readBoxes(u8, moof.start + moof.header, moof.end).filter(b => b.type === 'traf')) {
    const parts = readBoxes(u8, traf.start + traf.header, traf.end);
    const tfhd = parts.find(b => b.type === 'tfhd'), tfdt = parts.find(b => b.type === 'tfdt');
    if (tfhd && tfdt) out[trackId ?? view(u8).getUint32(tfhd.start + 12)] = readTfdt(u8, tfdt);
  }
  return out;
}

/** Parses a sidx box that starts at u8[0] and sits at `fileOffset` in its file. */
export function parseSidx(u8, fileOffset) {
  const b = readBoxes(u8).find(x => x.type === 'sidx');
  if (!b) throw new Error('No segment index (sidx) found');
  const dv = view(u8);
  let p = b.start + b.header;
  const version = u8[p];
  p += 4 + 4; // full box header + reference_ID
  const timescale = dv.getUint32(p); p += 4;
  let earliest, firstOffset;
  if (version === 0) { earliest = dv.getUint32(p); firstOffset = dv.getUint32(p + 4); p += 8; }
  else { earliest = Number(dv.getBigUint64(p)); firstOffset = Number(dv.getBigUint64(p + 8)); p += 16; }
  p += 2;
  const count = dv.getUint16(p); p += 2;
  let offset = fileOffset + b.end + firstOffset;
  let time = earliest;
  const refs = [];
  for (let i = 0; i < count; i++) {
    const sizeWord = dv.getUint32(p);
    const dur = dv.getUint32(p + 4);
    p += 12;
    const size = sizeWord & 0x7fffffff;
    refs.push({ offset, length: size, time: time / timescale, duration: dur / timescale });
    offset += size;
    time += dur;
  }
  return refs;
}

// ---------------------------------------------------------------- live recording

/** Track id -> default sample duration (ticks), from an init segment. */
export function defaultDurations(init) {
  const out = {};
  const info = inspectInit(init);
  const mvex = info.moovKids.find(b => b.type === 'mvex');
  for (const t of mvex ? kids(init, mvex) : []) {
    if (t.type === 'trex') out[view(init).getUint32(t.start + 12)] = view(init).getUint32(t.start + 20);
  }
  return out;
}

/** Track id -> { start, end } decode times (ticks) covered by a media segment. */
export function timeSpans(u8, trackId, defaults = {}) {
  const out = {};
  const dv = view(u8);
  for (const moof of readBoxes(u8)) {
    if (moof.type !== 'moof') continue;
    for (const traf of kids(u8, moof)) {
      if (traf.type !== 'traf') continue;
      const parts = kids(u8, traf);
      const tfhd = parts.find(b => b.type === 'tfhd'), tfdt = parts.find(b => b.type === 'tfdt');
      if (!tfhd || !tfdt) continue;
      const id = trackId ?? dv.getUint32(tfhd.start + 12);
      const hf = dv.getUint32(tfhd.start + 8) & 0xffffff;
      let fallback = defaults[id] || 0;
      if (hf & 0x8) fallback = dv.getUint32(tfhd.start + 16 + (hf & 0x1 ? 8 : 0) + (hf & 0x2 ? 4 : 0));
      const start = readTfdt(u8, tfdt);
      let end = start;
      for (const run of parts.filter(b => b.type === 'trun')) {
        const f = dv.getUint32(run.start + 8) & 0xffffff;
        const count = dv.getUint32(run.start + 12);
        if (!(f & 0x100)) { end += count * fallback; continue; }
        const stride = 4 * [0x100, 0x200, 0x400, 0x800].filter(bit => f & bit).length;
        const first = run.start + 16 + (f & 0x1 ? 4 : 0) + (f & 0x4 ? 4 : 0);
        for (let i = 0; i < count; i++) end += dv.getUint32(first + i * stride);
      }
      const s = out[id];
      out[id] = s ? { start: Math.min(s.start, start), end: Math.max(s.end, end) } : { start, end };
    }
  }
  return out;
}

/** Fingerprint of the codec settings: segments with another one cannot share a file. */
export function codecSignature(init, handler) {
  const { traks } = inspectInit(init);
  return traks.filter(t => !handler || t.handler === handler).map(t => {
    const b = findPath(init, t.box, ['mdia', 'minf', 'stbl', 'stsd']);
    let h = 0x811c9dc5;
    for (let i = b.start; i < b.end; i++) h = Math.imul(h ^ init[i], 0x01000193) >>> 0;
    return t.handler + h.toString(16);
  }).join('+');
}

/**
 * A recording's length is only known at the end. Makes room for it in the init
 * segment and says where to write it: [{ at, bytes: 4 | 8, scale }].
 */
export function reserveDuration(init) {
  const info = inspectInit(init);
  const mvhd = info.moovKids.find(b => b.type === 'mvhd');
  const scaleAt = b => b.start + 12 + (init[b.start + 8] === 1 ? 16 : 8);
  const scale = view(init).getUint32(scaleAt(mvhd));
  const parts = info.moovKids.map(b => {
    if (b.type !== 'mvex') return init.slice(b.start, b.end);
    const rest = kids(init, b).filter(k => k.type !== 'mehd').map(k => init.slice(k.start, k.end));
    return makeBox('mvex', makeBox('mehd', new Uint8Array([1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])), ...rest);
  });
  const out = concat([info.ftyp ? init.slice(info.ftyp.start, info.ftyp.end) : new Uint8Array(0), makeBox('moov', ...parts)]);
  const moov = inspectInit(out);
  // Some live encoders announce a made-up length here; players would believe it.
  const clear = (b, v0, v1) => { const long = out[b.start + 8] === 1; const at = b.start + (long ? v1 : v0); out.fill(0, at, at + (long ? 8 : 4)); };
  for (const b of moov.moovKids) {
    if (b.type === 'mvhd') clear(b, 24, 32);
    if (b.type !== 'trak') continue;
    clear(kids(out, b).find(k => k.type === 'tkhd'), 28, 36);
    clear(findPath(out, b, ['mdia', 'mdhd']), 24, 32);
  }
  const mehd = kids(out, moov.moovKids.find(b => b.type === 'mvex')).find(b => b.type === 'mehd');
  return { init: out, slots: [{ at: mehd.start + 12, bytes: 8, scale }] };
}
