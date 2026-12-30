// Only the sound of a video: takes the sound track out of fragmented MP4 (HLS, DASH) and
// out of ordinary MP4 files, without re-encoding and, for files, without fetching the picture.
import { readBoxes, makeBox, concat, inspectInit, DrmError, reserveDuration } from './mp4.js';

const view = u8 => new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
const kids = (u8, b) => readBoxes(u8, b.start + b.header, b.end);
const find = (u8, b, ...path) => path.reduce((cur, t) => cur && kids(u8, cur).find(x => x.type === t), b) || null;
const cut = (u8, b) => u8.slice(b.start, b.end);
const fatal = m => Object.assign(new Error(m), { fatal: true });
const NO_SOUND = 'This video has no sound that can be saved separately';

const trackId = (u8, trak) => { const h = find(u8, trak, 'tkhd'); return view(u8).getUint32(h.start + 12 + (u8[h.start + 8] === 1 ? 16 : 8)); };

// ---------------------------------------------------------------- fragmented MP4

/** Init segment with only the sound track. from: what soundFragments() needs, or null when there was nothing else in it. */
export function soundInit(init) {
  const info = inspectInit(init);
  if (info.drm) throw new DrmError();
  const trak = info.traks.find(t => t.handler === 'soun');
  if (!trak) throw fatal(NO_SOUND);
  const id = trackId(init, trak.box);
  const mvex = info.moovKids.find(b => b.type === 'mvex');
  const inside = mvex ? kids(init, mvex) : [];
  const trex = inside.find(b => b.type === 'trex' && view(init).getUint32(b.start + 12) === id);
  const keep = inside.filter(b => b.type === 'mehd' || b === trex);
  const mvhd = info.moovKids.find(b => b.type === 'mvhd');
  const out = concat([
    info.ftyp ? cut(init, info.ftyp) : new Uint8Array(0),
    makeBox('moov', cut(init, mvhd), cut(init, trak.box), makeBox('mvex', ...keep.map(b => cut(init, b))))
  ]);
  return { init: out, from: info.traks.length > 1 ? { id, size: trex ? view(init).getUint32(trex.start + 24) : 0 } : null };
}

/** The sound fragments of a media segment. srcOffset: where u8 started in its file. */
export function soundFragments(u8, { id, size: usual }, srcOffset = 0) {
  const dv = view(u8);
  const parts = [];
  for (const moof of readBoxes(u8).filter(b => b.type === 'moof')) {
    const inside = kids(u8, moof);
    const trafs = [];   // { head: [boxes], runs: [{ flags, body }], data: [slices] }
    let end = moof.start; // without any base, data follows that of the track before
    for (const traf of inside.filter(b => b.type === 'traf')) {
      const boxes = kids(u8, traf);
      const tfhd = boxes.find(b => b.type === 'tfhd');
      const flags = dv.getUint32(tfhd.start + 8) & 0xffffff;
      const mine = dv.getUint32(tfhd.start + 12) === id;
      let p = tfhd.start + 16;
      let base = flags & 0x20000 || !trafs.first ? moof.start : end;
      trafs.first = true;
      if (flags & 1) { base = Number(dv.getBigUint64(p)) - srcOffset; p += 8; }
      if (flags & 2) p += 4;
      if (flags & 8) p += 4;
      const fixed = flags & 0x10 ? dv.getUint32(p) : usual;
      const out = { boxes, tfhd, flags, runs: [], data: [] };
      let at = base;
      for (const run of boxes.filter(b => b.type === 'trun')) {
        const f = dv.getUint32(run.start + 8) & 0xffffff, n = dv.getUint32(run.start + 12);
        let q = run.start + 16;
        if (f & 1) { at = base + dv.getInt32(q); q += 4; }
        const rest = q;
        if (f & 4) q += 4;
        const stride = 4 * [0x100, 0x200, 0x400, 0x800].filter(bit => f & bit).length;
        let len = 0;
        if (f & 0x200) for (let i = 0, s = q + (f & 0x100 ? 4 : 0); i < n; i++, s += stride) len += dv.getUint32(s);
        else len = n * fixed;
        if (mine) {
          if (at < 0 || at + len > u8.length) throw new Error('A piece of the sound is incomplete');
          out.runs.push({ f, n, rest: u8.slice(rest, run.end), len });
          out.data.push(u8.subarray(at, at + len));
        }
        at += len;
      }
      end = at;
      if (mine) {
        if (boxes.some(b => b.type === 'senc')) throw new DrmError();
        trafs.push(out);
      }
    }
    if (!trafs.some(t => t.data.length)) continue;
    const mfhd = inside.find(b => b.type === 'mfhd');
    const build = start => {
      let at = start;
      return makeBox('moof', cut(u8, mfhd), ...trafs.map(t => {
        const old = u8.slice(t.tfhd.start + 12 + 4 + (t.flags & 1 ? 8 : 0), t.tfhd.end);
        const head = new Uint8Array(8);
        view(head).setUint32(0, (t.flags & ~1) | 0x20000);
        view(head).setUint32(4, id);
        const tfdt = t.boxes.find(b => b.type === 'tfdt');
        return makeBox('traf', makeBox('tfhd', head, old), ...(tfdt ? [cut(u8, tfdt)] : []), ...t.runs.map(r => {
          const h = new Uint8Array(12);
          view(h).setUint32(0, r.f | 1);
          view(h).setUint32(4, r.n);
          view(h).setUint32(8, at);
          at += r.len;
          return makeBox('trun', h, r.rest);
        }));
      }));
    };
    parts.push(build(build(0).length + 8), makeBox('mdat', ...trafs.flatMap(t => t.data)));
  }
  return concat(parts);
}

// ---------------------------------------------------------------- ordinary MP4 files

const GAP = 256 * 1024;       // fetching this much picture is cheaper than another request
const PIECE = 4 * 1024 * 1024;

/** Finds the index of an MP4 file. read(offset, length) gives bytes of it; total is its size. */
export async function readIndex(read, total) {
  let head = await read(0, Math.min(total, 65536)), from = 0;
  for (let pos = 0; pos + 8 <= total;) {
    if (pos < from || pos + 16 > from + head.length) { from = pos; head = await read(pos, Math.min(16, total - pos)); }
    const p = pos - from, dv = view(head);
    let size = dv.getUint32(p);
    const type = String.fromCharCode(...head.subarray(p + 4, p + 8));
    if (size === 1 && p + 16 <= head.length) size = Number(dv.getBigUint64(p + 8));
    if (size === 0) size = total - pos;
    if (size < 8 || !/^[\w \u00a9]{4}$/.test(type) || type === 'moof') break;
    if (type === 'moov') {
      if (size > 100e6) break;
      return pos >= from && pos + size <= from + head.length ? head.slice(p, p + size) : read(pos, size);
    }
    pos += size;
  }
  throw fatal('This file is not an MP4 whose sound can be saved separately');
}

/** What to fetch for the sound of a file, from its index (moov). Returns { init, jobs, seconds }. */
export function planSound(moov) {
  const root = { start: 0, header: 8, end: moov.length };
  const dv = view(moov);
  const boxes = kids(moov, root);
  if (boxes.some(b => b.type === 'mvex')) throw fatal('This file is not an MP4 whose sound can be saved separately');
  if (boxes.some(b => b.type === 'pssh')) throw new DrmError();
  const trak = boxes.filter(b => b.type === 'trak').find(b => {
    const h = find(moov, b, 'mdia', 'hdlr');
    return h && String.fromCharCode(...moov.subarray(h.start + 16, h.start + 20)) === 'soun';
  });
  if (!trak) throw fatal(NO_SOUND);
  const minf = find(moov, trak, 'mdia', 'minf'), stbl = find(moov, minf, 'stbl');
  const table = t => { const b = find(moov, stbl, t); return b && { at: b.start + b.header + 8, n: dv.getUint32(b.start + b.header + 4), b }; };
  const stsd = table('stsd'), stts = table('stts'), stsc = table('stsc'), stsz = table('stsz');
  const co64 = table('co64'), stco = co64 || table('stco');
  if (!stsd || !stts || !stsc || !stsz || !stco) throw fatal('This file is not an MP4 whose sound can be saved separately');
  if (String.fromCharCode(...moov.subarray(stsd.at + 4, stsd.at + 8)) === 'enca') throw new DrmError();

  // Sample sizes: one for all, or a list.
  const same = stsz.n, count = dv.getUint32(stsz.at);
  const sizes = new Uint32Array(count).fill(same);
  if (!same) for (let i = 0; i < count; i++) sizes[i] = dv.getUint32(stsz.at + 4 + i * 4);
  const durs = new Uint32Array(count);
  for (let i = 0, s = 0; i < stts.n; i++) {
    const n = dv.getUint32(stts.at + i * 8), d = dv.getUint32(stts.at + i * 8 + 4);
    durs.fill(d, s, s += n);
  }

  // Chunks -> pieces to fetch; close neighbours share a request.
  const mdhd = find(moov, trak, 'mdia', 'mdhd');
  const scale = dv.getUint32(mdhd.start + 12 + (moov[mdhd.start + 8] === 1 ? 16 : 8));
  const jobs = [];
  let sample = 0, ticks = 0, rule = 0, job = null;
  for (let c = 0; c < stco.n && sample < count; c++) {
    while (rule + 1 < stsc.n && dv.getUint32(stsc.at + (rule + 1) * 12) <= c + 1) rule++;
    const n = Math.min(dv.getUint32(stsc.at + rule * 12 + 4), count - sample);
    const at = co64 ? Number(dv.getBigUint64(stco.at + c * 8)) : dv.getUint32(stco.at + c * 4);
    let len = 0, dur = 0;
    for (let i = sample; i < sample + n; i++) { len += sizes[i]; dur += durs[i]; }
    const end = job && job.range.offset + job.range.length;
    if (!job || at < end || at - end > GAP || at + len - job.range.offset > PIECE) {
      jobs.push(job = { track: 'a', range: { offset: at, length: 0 }, time: ticks / scale, ticks, first: sample, count: 0, chunks: [] });
    }
    job.chunks.push({ at: at - job.range.offset, len });
    job.range.length = at + len - job.range.offset;
    job.count += n;
    sample += n;
    ticks += dur;
  }

  const text = s => new TextEncoder().encode(s);
  const empty = (t, n = 8) => makeBox(t, new Uint8Array(n));
  const tkhd = find(moov, trak, 'tkhd');
  const id = trackId(moov, trak);
  const trex = new Uint8Array(24);
  view(trex).setUint32(4, id);
  view(trex).setUint32(8, 1);
  const mdia = find(moov, trak, 'mdia');
  const init = concat([
    makeBox('ftyp', text('M4A '), new Uint8Array([0, 0, 2, 0]), text('M4A isomiso6mp42')),
    makeBox('moov', cut(moov, boxes.find(b => b.type === 'mvhd')),
      makeBox('trak', cut(moov, tkhd),
        makeBox('mdia', ...kids(moov, mdia).filter(b => b.type === 'mdhd' || b.type === 'hdlr').map(b => cut(moov, b)),
          makeBox('minf', ...kids(moov, minf).filter(b => b.type === 'smhd' || b.type === 'dinf').map(b => cut(moov, b)),
            makeBox('stbl', cut(moov, stsd.b), empty('stts'), empty('stsc'), empty('stsz', 12), empty('stco'))))),
      makeBox('mvex', makeBox('trex', trex)))
  ]);
  // The length is known already.
  const { init: out, slots } = reserveDuration(init);
  for (const s of slots) view(out).setBigUint64(s.at, BigInt(Math.round((ticks / scale) * s.scale)));
  return { init: out, jobs, sizes, durs, id, seconds: ticks / scale };
}

/** One fetched piece as a fragment of the new file. */
export function soundPiece({ sizes, durs, id }, job, data, seq) {
  const run = new Uint8Array(12 + job.count * 8);
  const dv = view(run);
  dv.setUint32(0, 0x301);
  dv.setUint32(4, job.count);
  for (let i = 0; i < job.count; i++) {
    dv.setUint32(12 + i * 8, durs[job.first + i]);
    dv.setUint32(16 + i * 8, sizes[job.first + i]);
  }
  const num = (...list) => { const b = new Uint8Array(list.length * 4); list.forEach((n, i) => view(b).setUint32(i * 4, n)); return b; };
  const build = () => makeBox('moof', makeBox('mfhd', num(0, seq)),
    makeBox('traf', makeBox('tfhd', num(0x020020, id, 0x02000000)),
      makeBox('tfdt', num(0x01000000, Math.floor(job.ticks / 2 ** 32), job.ticks % 2 ** 32)), makeBox('trun', run)));
  dv.setUint32(8, build().length + 8);
  return concat([build(), makeBox('mdat', ...job.chunks.map(c => data.subarray(c.at, c.at + c.len)))]);
}
