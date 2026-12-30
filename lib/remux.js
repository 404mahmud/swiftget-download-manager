// MPEG-TS (or packed sound) -> fragmented MP4, segment by segment and without re-encoding.
// Handles H.264 and HEVC with AAC, MP3, AC-3 or E-AC-3 (Dolby Digital, Plus); plan()
// returns null for anything else and the stream is then saved as .ts, as it is.
//
// Times inside are 90 kHz ticks. Every "gen" (stretch between discontinuities) has its
// own clock and is placed right after the previous one, so the file has one timeline.
import { parsePat, pmtStreams, sectionStart, payloadStart, syncOffset, looksLikeTs, audioFrame, id3Timestamp } from './ts.js';
import { makeBox, concat } from './mp4.js';

const PKT = 188;
const WRAP = 0x200000000;
const AAC_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];
const VIDEO_TYPES = new Set([0x01, 0x02, 0x10, 0x1b, 0x20, 0x24, 0x33, 0xd1, 0xdb, 0xea]);
const SOUND_TYPES = new Set([0x03, 0x04, 0x0f, 0x11, 0x81, 0x82, 0x83, 0x84, 0x85, 0x86, 0x87, 0x8a, 0xc1, 0xc2, 0xcf]);
const PICTURES = { 0x1b: 'avc', 0x24: 'hevc' };
const SOUNDS = [0x0f, 0x03, 0x04, 0x81, 0x87];
const u32 = n => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const u16 = n => [(n >>> 8) & 255, n & 255];
const u64 = n => [...u32(Math.floor(n / 0x100000000)), ...u32(n % 0x100000000)];
const bytes = (...a) => Uint8Array.from(a.flat());

// ---------------------------------------------------------------- TS -> PES

/** Collects the PES packets of the picture and sound streams of a transport stream. */
class Demuxer {
  constructor(want) {
    this.want = want;            // e.g. { v: true, a: true }
    this.pmtPid = null;
    this.streams = null;         // [{ type, pid }]
    this.open = {};              // track -> PES still being received
    this.last = null;            // picture whose end may follow at the start of the next PES
  }

  push(input, n = 0) {
    const out = [];
    for (let p = syncOffset(input); p + PKT <= input.length; p += PKT) {
      if (input[p] !== 0x47) continue;
      const pid = ((input[p + 1] & 0x1f) << 8) | input[p + 2];
      const start = (input[p + 1] & 0x40) !== 0;
      if (pid === 0) { if (start) this.pmtPid = parsePat(input, p) ?? this.pmtPid; continue; }
      if (pid === this.pmtPid) {
        const s = start ? sectionStart(input, p) : -1;
        if (s >= 0 && input[s] === 0x02) this.streams = pmtStreams(input, s);
        continue;
      }
      if (!this.streams) continue;
      const track = this.want.v && pid === this.pid('v') ? 'v' : this.want.a && pid === this.pid('a') ? 'a' : null;
      if (!track) continue;
      const at = payloadStart(input, p);
      if (at < 0 || at >= p + PKT) continue;
      if (start) {
        this.close(track, out);
        const pes = pesHeader(input, at, p + PKT);
        if (!pes) continue;
        // Random access flag: a player may start decoding here.
        pes.rai = ((input[p + 3] >> 5) & 1) === 1 && input[p + 4] > 0 && (input[p + 5] & 0x40) !== 0;
        pes.n = n;
        this.open[track] = pes;
      } else if (this.open[track]) {
        const o = this.open[track];
        o.parts.push(input.subarray(at, p + PKT));
        o.size += p + PKT - at;
      }
      const o = this.open[track];
      if (o && o.length !== null && o.size >= o.length) this.close(track, out);
    }
    // The buffers are reused by nobody, but an unfinished PES must not pin a whole segment.
    for (const o of Object.values(this.open)) if (o) o.parts = [concat(o.parts)];
    if (this.last) this.last.data = this.last.data.slice();
    return out;
  }

  pid(track) {
    const list = this.streams.filter(s => (track === 'v' ? PICTURES[s.type] : SOUNDS.includes(s.type)));
    return list.length ? list[0].pid : -1;
  }

  close(track, out) {
    const o = this.open[track];
    this.open[track] = null;
    if (!o || !o.size) return;
    let data = concat(o.parts);
    if (o.length !== null) data = data.subarray(0, o.length);
    const pes = { track, pts: o.pts, dts: o.dts, rai: o.rai, data, n: o.n };
    if (track === 'v') this.align(pes, out);
    else out.push(pes);
  }

  // A PES need not begin with a new picture: what comes before its first start code is the
  // end of the picture before it. The start code itself can be cut in two as well.
  align(pes, out) {
    const { last } = this;
    if (!last) { this.last = pes; return; }
    let zeros = 0;
    while (zeros < 2 && last.data.length > zeros && last.data[last.data.length - 1 - zeros] === 0) zeros++;
    const all = zeros ? concat([last.data.subarray(last.data.length - zeros), pes.data]) : pes.data;
    let at = 0;
    while (at + 2 < all.length && (all[at] || all[at + 1] || all[at + 2] !== 1)) at++;
    const whole = at + 2 < all.length; // does a picture start in here at all?
    const end = whole ? at : all.length;
    last.data = concat([last.data.subarray(0, last.data.length - zeros), all.subarray(0, end)]);
    if (!whole) return;
    pes.data = all.subarray(at);
    out.push(last);
    this.last = pes;
  }

  /** Segments that what is still in memory came from. */
  pending() { return [...Object.values(this.open), this.last].filter(Boolean).map(o => o.n); }

  flush() {
    const out = [];
    for (const t of ['v', 'a']) this.close(t, out);
    if (this.last) out.push(this.last);
    this.last = null;
    return out;
  }
}

function pesHeader(u8, p, end) {
  if (u8[p] || u8[p + 1] || u8[p + 2] !== 1) return null;
  const total = (u8[p + 4] << 8) | u8[p + 5];
  const flags = u8[p + 7] >> 6, head = 9 + u8[p + 8];
  const stamp = q => ((u8[q] >> 1) & 7) * 0x40000000 + ((u8[q + 1] << 22) | ((u8[q + 2] >> 1) << 15) | (u8[q + 3] << 7) | (u8[q + 4] >> 1));
  const pts = flags & 2 ? stamp(p + 9) : null;
  const dts = flags === 3 ? stamp(p + 14) : pts;
  const body = u8.subarray(Math.min(end, p + head), end);
  return { pts, dts, parts: [body], size: body.length, length: total ? total + 6 - head : null };
}

// ---------------------------------------------------------------- H.264

function nalUnits(u8) {
  const out = [];
  let start = -1;
  const n = u8.length;
  for (let i = 0; i + 2 < n; i++) {
    if (u8[i + 2] > 1) { i += 2; continue; }
    if (u8[i] || u8[i + 1] || u8[i + 2] !== 1) continue;
    if (start >= 0) out.push(trim(u8, start, i));
    start = i + 3;
    i += 2;
  }
  if (start >= 0) out.push(trim(u8, start, n));
  return out.filter(x => x.length);
}
// Zero bytes before the next start code belong to it, not to this unit.
function trim(u8, a, b) {
  while (b > a && u8[b - 1] === 0) b--;
  return u8.subarray(a, b);
}

class Bits {
  constructor(nal, plain) { // plain: without the escape bytes of video headers
    if (plain) { this.b = nal; this.p = 0; return; }
    const out = [];
    for (let i = 0; i < nal.length; i++) if (!(i > 1 && nal[i] === 3 && nal[i - 1] === 0 && nal[i - 2] === 0)) out.push(nal[i]);
    this.b = out; this.p = 0;
  }
  bit() { const v = (this.b[this.p >> 3] >> (7 - (this.p & 7))) & 1; this.p++; return v || 0; }
  bits(n) { let v = 0; while (n--) v = v * 2 + this.bit(); return v; }
  ue() { let z = 0; while (!this.bit() && z < 32) z++; return 2 ** z - 1 + this.bits(z); }
  se() { const v = this.ue(); return v & 1 ? (v + 1) / 2 : -v / 2; }
}

const SAR = [[1, 1], [1, 1], [12, 11], [10, 11], [16, 11], [40, 33], [24, 11], [20, 11], [32, 11], [80, 33], [18, 11], [15, 11], [64, 33], [160, 99], [4, 3], [3, 2], [2, 1]];

export function parseSps(nal) {
  const r = new Bits(nal);
  r.bits(8);
  const profile = r.bits(8);
  r.bits(16);
  r.ue();
  let chroma = 1, planes = 0;
  if ([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135].includes(profile)) {
    chroma = r.ue();
    if (chroma === 3) planes = r.bit();
    r.ue(); r.ue(); r.bit();
    if (r.bit()) {
      for (let i = 0; i < (chroma === 3 ? 12 : 8); i++) {
        if (!r.bit()) continue;
        let last = 8, next = 8;
        for (let j = 0; j < (i < 6 ? 16 : 64); j++) {
          if (next) next = (last + r.se() + 256) % 256;
          last = next || last;
        }
      }
    }
  }
  r.ue();
  const poc = r.ue();
  if (poc === 0) r.ue();
  else if (poc === 1) { r.bit(); r.se(); r.se(); for (let n = r.ue(); n > 0; n--) r.se(); }
  r.ue(); r.bit();
  const mbW = r.ue() + 1, mapH = r.ue() + 1, frameOnly = r.bit();
  if (!frameOnly) r.bit();
  r.bit();
  let crop = [0, 0, 0, 0];
  if (r.bit()) crop = [r.ue(), r.ue(), r.ue(), r.ue()];
  const cx = chroma === 1 || chroma === 2 ? 2 : 1, cy = (chroma === 1 ? 2 : 1) * (2 - frameOnly);
  let sar = [1, 1];
  if (r.bit() && r.bit()) {
    const idc = r.bits(8);
    sar = idc === 255 ? [r.bits(16), r.bits(16)] : SAR[idc] || [1, 1];
    if (!sar[0] || !sar[1]) sar = [1, 1];
  }
  return {
    width: mbW * 16 - (crop[0] + crop[1]) * (planes ? 1 : cx),
    height: (2 - frameOnly) * mapH * 16 - (crop[2] + crop[3]) * (planes ? 2 - frameOnly : cy),
    sar
  };
}

// ---------------------------------------------------------------- HEVC

const isHevcSet = t => t >= 32 && t <= 34; // VPS, SPS, PPS
const hevcType = nal => (nal[0] >> 1) & 63;

export function parseHevcSps(nal) {
  const r = new Bits(nal);
  r.bits(16 + 4);
  const layers = r.bits(3), nested = r.bit();
  const profile = [r.bits(8)];                             // space, tier, profile
  for (let i = 0; i < 10; i++) profile.push(r.bits(8));    // compatibility and constraint flags
  const level = r.bits(8);
  const present = [];
  for (let i = 0; i < layers; i++) present.push([r.bit(), r.bit()]);
  if (layers) for (let i = layers; i < 8; i++) r.bits(2);
  for (const [p, l] of present) { if (p) r.bits(88); if (l) r.bits(8); }
  r.ue();
  const chroma = r.ue();
  const planes = chroma === 3 ? r.bit() : 0;
  let width = r.ue(), height = r.ue();
  if (r.bit()) {
    const [left, right, top, bottom] = [r.ue(), r.ue(), r.ue(), r.ue()];
    const cx = !planes && (chroma === 1 || chroma === 2) ? 2 : 1, cy = !planes && chroma === 1 ? 2 : 1;
    width -= (left + right) * cx;
    height -= (top + bottom) * cy;
  }
  return { width, height, sar: [1, 1], profile, level, chroma, luma8: r.ue(), chroma8: r.ue(), layers: layers + 1, nested };
}

function hvcC({ vps, sps, pps, profile, level, chroma, luma8, chroma8, layers, nested }) {
  const list = [[32, vps], [33, sps], [34, pps]].map(([type, nal]) => concat([bytes(0x80 | type, u16(1), u16(nal.length)), nal]));
  return makeBox('hvcC', bytes(1, profile, level, u16(0xf000), 0xfc, 0xfc | chroma, 0xf8 | luma8, 0xf8 | chroma8, u16(0), (layers << 3) | (nested << 2) | 3, list.length), ...list);
}

const hex = u8 => [...u8].map(b => b.toString(16).padStart(2, '0')).join('');

/** PES payload -> access units [{ nals, key, sets }] (normally exactly one). */
function accessUnits(data, rai, hevc) {
  const list = [];
  let cur = null;
  for (const nal of nalUnits(data)) {
    if (hevc) {
      const type = hevcType(nal);
      if (!cur || (type === 35 && cur.pic)) list.push(cur = { nals: [], pic: false, key: false, sets: [] });
      if (type === 35 || type === 38) continue; // delimiter, filler
      if (isHevcSet(type)) cur.sets.push(nal);
      if (type < 32) cur.pic = true;
      if (type >= 16 && type <= 23) cur.key = true;
      cur.nals.push(nal);
      continue;
    }
    const type = nal[0] & 31;
    if (!cur || (type === 9 && cur.pic)) list.push(cur = { nals: [], pic: false, key: false, sets: [] });
    if (type === 9 || type === 12) continue; // delimiter, filler
    if (type === 7 || type === 8) cur.sets.push(nal);
    if (type >= 1 && type <= 5) cur.pic = true;
    if (type === 5) cur.key = true;
    cur.nals.push(nal);
  }
  const units = list.filter(u => u.pic);
  // Streams with "open" groups of pictures mark their entry points instead of using IDR.
  if (units[0] && rai && units[0].sets.length) units[0].key = true;
  return units;
}

// ---------------------------------------------------------------- MP4 boxes

const full = (type, version, flags, ...p) => makeBox(type, bytes(version, (flags >> 16) & 255, (flags >> 8) & 255, flags & 255), ...p);
const MATRIX = [0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000].flatMap(u32);

function trak(id, handler, timescale, w, h, mediaHeader, entry) {
  const audio = handler === 'soun';
  const empty = t => full(t, 0, 0, bytes(u32(0)));
  return makeBox('trak',
    full('tkhd', 0, 7, bytes(u32(0), u32(0), u32(id), u32(0), u32(0), u32(0), u32(0), u16(0), u16(audio ? 1 : 0), u16(audio ? 0x100 : 0), u16(0), MATRIX, u32(w * 65536), u32(h * 65536))),
    makeBox('mdia',
      full('mdhd', 0, 0, bytes(u32(0), u32(0), u32(timescale), u32(0), u16(0x55c4), u16(0))),
      full('hdlr', 0, 0, bytes(u32(0), [...handler].map(c => c.charCodeAt(0)), u32(0), u32(0), u32(0), 0)),
      makeBox('minf', mediaHeader,
        makeBox('dinf', full('dref', 0, 0, bytes(u32(1)), full('url ', 0, 1))),
        makeBox('stbl', full('stsd', 0, 0, bytes(u32(1)), entry), empty('stts'), empty('stsc'), full('stsz', 0, 0, bytes(u32(0), u32(0))), empty('stco')))));
}

function videoTrak(id, cfg) {
  const { width, height, sar } = cfg;
  const { sps, pps } = cfg;
  const box = cfg.vps ? hvcC(cfg) : avcC(sps, pps);
  const entry = makeBox(cfg.vps ? 'hvc1' : 'avc1', bytes(0, 0, 0, 0, 0, 0, u16(1), Array(16).fill(0), u16(width), u16(height), u32(0x480000), u32(0x480000), u32(0), u16(1), Array(32).fill(0), u16(24), 0xff, 0xff),
    box, ...(sar[0] !== sar[1] ? [makeBox('pasp', bytes(u32(sar[0]), u32(sar[1])))] : []));
  return trak(id, 'vide', 90000, Math.round((width * sar[0]) / sar[1]), height, full('vmhd', 0, 1, bytes(0, 0, 0, 0, 0, 0, 0, 0)), entry);
}

function avcC(sps, pps) {
  const high = [100, 110, 122, 144].includes(sps[1]);
  const bits = high ? chromaOf(sps) : null;
  return makeBox('avcC', bytes(1, sps[1], sps[2], sps[3], 0xff, 0xe1, u16(sps.length)), sps, bytes(1, u16(pps.length)), pps,
    bits ? bytes(0xfc | bits.chroma, 0xf8 | bits.luma8, 0xf8 | bits.chroma8, 0) : new Uint8Array(0));
}

function chromaOf(sps) {
  const r = new Bits(sps);
  r.bits(32);
  r.ue();
  const chroma = r.ue();
  if (chroma === 3) r.bit();
  return { chroma, luma8: r.ue(), chroma8: r.ue() };
}

function audioTrak(id, cfg) {
  if (cfg.dolby) {
    const plus = cfg.dolby === 'ec-3';
    const entry = makeBox(cfg.dolby, bytes(0, 0, 0, 0, 0, 0, u16(1), u32(0), u32(0), u16(cfg.channels), u16(16), u32(0), u32(cfg.rate * 65536)), makeBox(plus ? 'dec3' : 'dac3', bytes(cfg.box)));
    return trak(id, 'soun', cfg.rate, 0, 0, full('smhd', 0, 0, bytes(u32(0))), entry);
  }
  const desc = (tag, ...p) => { const b = concat(p); return concat([bytes(tag, 0x80, 0x80, 0x80, b.length), b]); };
  const dsi = cfg.aac ? [desc(5, bytes((cfg.object << 3) | (cfg.rateIndex >> 1), ((cfg.rateIndex & 1) << 7) | (cfg.channels << 3)))] : [];
  const oti = cfg.aac ? 0x40 : cfg.rate < 32000 ? 0x69 : 0x6b;
  const esds = full('esds', 0, 0, desc(3, bytes(u16(id), 0), desc(4, bytes(oti, 0x15, 0, 0, 0, u32(0), u32(0)), ...dsi), desc(6, bytes(2))));
  const channels = cfg.channels === 7 ? 8 : cfg.channels;
  const entry = makeBox('mp4a', bytes(0, 0, 0, 0, 0, 0, u16(1), u32(0), u32(0), u16(channels), u16(16), u32(0), u32(cfg.rate * 65536)), esds);
  return trak(id, 'soun', cfg.rate, 0, 0, full('smhd', 0, 0, bytes(u32(0))), entry);
}

function initSegment(video, audio) {
  const ids = [video && 1, audio && 2].filter(Boolean);
  return concat([
    makeBox('ftyp', new TextEncoder().encode('isom'), bytes(u32(0x200)), new TextEncoder().encode('isomiso2iso6avc1mp41')),
    makeBox('moov',
      full('mvhd', 0, 0, bytes(u32(0), u32(0), u32(1000), u32(0), u32(0x10000), u16(0x100), u16(0), u32(0), u32(0), MATRIX, Array(24).fill(0), u32(3))),
      ...(video ? [videoTrak(1, video)] : []), ...(audio ? [audioTrak(2, audio)] : []),
      makeBox('mvex', ...ids.map(id => full('trex', 0, 0, bytes(u32(id), u32(1), u32(0), u32(0), u32(0))))))
  ]);
}

/** One moof + mdat. samples: [{ parts, size, dur, key, cts }] */
function fragment(seq, id, time, samples) {
  const video = id === 1;
  const n = samples.length;
  const row = video ? 16 : 4;
  const run = new Uint8Array(8 + n * row);
  const dv = new DataView(run.buffer);
  dv.setUint32(0, n);
  samples.forEach((s, i) => {
    const o = 8 + i * row;
    if (!video) return dv.setUint32(o, s.size);
    dv.setUint32(o, s.dur); dv.setUint32(o + 4, s.size);
    dv.setUint32(o + 8, s.key ? 0x02000000 : 0x01010000); dv.setInt32(o + 12, s.cts);
  });
  const tfhd = video ? full('tfhd', 0, 0x020000, bytes(u32(id)))
    : full('tfhd', 0, 0x020028, bytes(u32(id), u32(samples[0].dur), u32(0x02000000)));
  const build = () => makeBox('moof', full('mfhd', 0, 0, bytes(u32(seq))),
    makeBox('traf', tfhd, full('tfdt', 1, 0, bytes(u64(time))), full('trun', 1, video ? 0xf01 : 0x201, run)));
  dv.setUint32(4, build().length + 8); // where the data starts, counted from the moof
  return [build(), makeBox('mdat', ...samples.flatMap(s => s.parts))];
}

// ---------------------------------------------------------------- sound frames

const CHANNELS = [2, 1, 2, 3, 3, 4, 4, 5]; // by acmod, without the bass channel

/** What the header of a Dolby frame says. */
function dolbyHeader(u8, i) {
  const f = audioFrame(u8, i);
  if (!f || f.streamId !== 0xbd || i + 8 > u8.length) return null;
  const r = new Bits(u8.subarray(i, i + 8), true);
  r.bits(16);
  if (u8[i + 5] >> 3 <= 10) {
    r.bits(16);
    const fscod = r.bits(2), code = r.bits(6), bsid = r.bits(5), bsmod = r.bits(3), acmod = r.bits(3);
    if (acmod & 1 && acmod !== 1) r.bits(2);
    if (acmod & 4) r.bits(2);
    if (acmod === 2) r.bits(2);
    const lfe = r.bit();
    return { ...f, plus: false, first: true, fscod, code, bsid, bsmod, acmod, lfe };
  }
  const type = r.bits(2), sub = r.bits(3);
  r.bits(11);
  const fscod = r.bits(2);
  r.bits(2);
  const acmod = r.bits(3), lfe = r.bit(), bsid = r.bits(5);
  return { ...f, plus: true, first: type !== 1 && sub === 0, fscod, bsid, bsmod: 0, acmod, lfe };
}

/**
 * Dolby frames, grouped the way MP4 wants them: 1536 samples together with the extra
 * frames (further channels, Atmos) that belong to them.
 */
function dolbyFrames(u8) {
  const frames = [];
  let i = 0, group = null, cut = false; // cut: an extra frame of the last group is incomplete
  const close = () => {
    if (!group) return;
    const { head: h, extra } = group;
    const channels = CHANNELS[h.acmod] + h.lfe;
    let box;
    if (h.plus) {
      const rate = Math.round(((group.len * 8 * h.rate) / group.samples) / 1000);
      // One main stream; the extra one is announced so that players look for it.
      const main = (h.fscod << 22) | (h.bsid << 17) | (h.acmod << 9) | (h.lfe << 8) | ((extra ? 1 : 0) << 1);
      box = [...u16((rate & 0x1fff) << 3), (main >>> 16) & 255, (main >>> 8) & 255, main & 255, ...(extra ? [0] : [])];
    } else {
      const v = (h.fscod << 22) | (h.bsid << 17) | (h.bsmod << 14) | (h.acmod << 11) | (h.lfe << 10) | ((h.code >> 1) << 5);
      box = [(v >>> 16) & 255, (v >>> 8) & 255, v & 255];
    }
    frames.push({ at: group.at, data: u8.subarray(group.at, group.at + group.len), cfg: { dolby: h.plus ? 'ec-3' : 'ac-3', rate: h.rate, channels, box }, samples: group.samples });
    group = null;
  };
  while (i + 8 <= u8.length) {
    const h = dolbyHeader(u8, i);
    if (!h) { i++; continue; }
    if (i + h.len > u8.length) { cut = !h.first; break; }
    if (h.first && (!group || group.samples >= 1536 || group.at + group.len !== i)) { close(); group = { at: i, len: 0, samples: 0, head: h, extra: false }; }
    if (group) {
      group.len += h.len;
      if (h.first) group.samples += h.samples;
      else group.extra = true;
    }
    i += h.len;
  }
  // The group is whole when the data ends with it; otherwise the rest comes in the next packet.
  if (group && (group.samples < 1536 || cut)) i = group.at;
  else close();
  return { frames, rest: u8.slice(i) };
}

/** Splits data into sound frames: { frames: [{ at, data, cfg, samples }], rest } */
function soundFrames(u8, dolby) {
  if (dolby) return dolbyFrames(u8);
  const frames = [];
  let i = 0;
  while (i + 7 <= u8.length) {
    const f = audioFrame(u8, i);
    if (!f || f.streamId !== 0xc0) { i++; continue; }
    if (i + f.len > u8.length) break;
    const aac = (u8[i + 1] & 0xf6) === 0xf0;
    if (aac) {
      const rateIndex = (u8[i + 2] >> 2) & 15;
      const cfg = { aac, object: (u8[i + 2] >> 6) + 1, rateIndex, rate: AAC_RATES[rateIndex], channels: ((u8[i + 2] & 1) << 2) | (u8[i + 3] >> 6) };
      frames.push({ at: i, data: u8.subarray(i + (u8[i + 1] & 1 ? 7 : 9), i + f.len), cfg, samples: 1024 });
    } else {
      frames.push({ at: i, data: u8.subarray(i, i + f.len), cfg: { aac, rate: f.rate, channels: u8[i + 3] >> 6 === 3 ? 1 : 2 }, samples: f.samples });
    }
    i += f.len;
  }
  return { frames, rest: u8.slice(i) };
}

/** Raw AAC/MP3 with an ID3 time stamp, as used by HLS for sound-only tracks. */
function packedPes(u8) {
  let i = 0, pts = null;
  while (i + 10 <= u8.length && u8[i] === 0x49 && u8[i + 1] === 0x44 && u8[i + 2] === 0x33) {
    const size = (u8[i + 6] << 21) | (u8[i + 7] << 14) | (u8[i + 8] << 7) | u8[i + 9];
    pts = id3Timestamp(u8, i, i + 10 + size) ?? pts;
    i += 10 + size;
  }
  return { track: 'a', pts, dts: pts, data: u8.subarray(i) };
}

// ---------------------------------------------------------------- remuxer

const sameSound = (a, b) => a.aac === b.aac && a.dolby === b.dolby && a.rate === b.rate && a.channels === b.channels;
const closest = (ts, ref) => ts + Math.round((ref - ts) / WRAP) * WRAP;

export class Remuxer {
  /** state comes from state(); it goes with the bytes returned so far. */
  constructor(state) {
    this.s = structuredClone(state);
    this.demux = {};
    this.held = null;                 // last picture: its duration is known when the next one arrives
    this.rest = new Uint8Array(0);    // start of a sound frame that continues in the next packet
    this.restFrom = 0;                // the segment it is in
  }

  /**
   * Looks at the first segment of each track. Returns { init, state, ext }, or null when
   * the stream cannot be stored in MP4 here. live: start exactly at the first picture.
   * sound: leave the picture out.
   */
  static plan(first, second, { live = false, sound = false } = {}) {
    const list = [];
    let streams = [];
    for (const [u8, want] of second ? [[first, { v: true }], [second, { a: true }]] : [[first, { v: !sound, a: true }]]) {
      if (looksLikeTs(u8)) {
        const d = new Demuxer(want);
        list.push(...d.push(u8), ...d.flush());
        const found = d.streams || [];
        streams = streams.concat(found.filter(s => (want.v && VIDEO_TYPES.has(s.type)) || (want.a && SOUND_TYPES.has(s.type))));
      } else if (want.a) {
        const pes = packedPes(u8);
        const one = audioFrame(pes.data, 0);
        if (!one || !soundFrames(pes.data.subarray(0, 20000), one.streamId === 0xbd).frames.length) return null;
        streams.push({ type: one.streamId === 0xbd ? 0x81 : 0x0f });
        list.push(pes);
      } else return null;
    }
    const pictures = streams.filter(s => VIDEO_TYPES.has(s.type)), sounds = streams.filter(s => SOUND_TYPES.has(s.type));
    if (pictures.length > 1 || sounds.length > 1 || !streams.length) return null;
    if (pictures.some(s => !PICTURES[s.type]) || sounds.some(s => !SOUNDS.includes(s.type))) return null;

    let video = null, audio = null;
    if (pictures.length && PICTURES[pictures[0].type] === 'hevc') {
      const nals = list.filter(p => p.track === 'v').flatMap(p => nalUnits(p.data));
      const [vps, sps, pps] = [32, 33, 34].map(t => nals.find(n => hevcType(n) === t));
      if (!vps || !sps || !pps) return null;
      video = { ...parseHevcSps(sps), vps, sps, pps };
    } else if (pictures.length) {
      const sets = list.filter(p => p.track === 'v').flatMap(p => nalUnits(p.data)).filter(n => [7, 8].includes(n[0] & 31));
      const sps = sets.find(n => (n[0] & 31) === 7), pps = sets.find(n => (n[0] & 31) === 8);
      if (!sps || !pps) return null;
      video = { ...parseSps(sps), sps, pps };
    }
    if (video && !(video.width > 0 && video.height > 0 && video.width < 16384 && video.height < 16384)) return null;
    if (sounds.length) {
      const f = list.filter(p => p.track === 'a').flatMap(p => soundFrames(p.data, sounds[0].type === 0x81 || sounds[0].type === 0x87).frames)[0];
      if (!f || !f.cfg.channels || !f.cfg.rate) return null;
      audio = f.cfg;
    }
    const v0 = list.find(p => p.track === 'v' && p.dts !== null), a0 = list.find(p => p.track === 'a' && p.pts !== null);
    let base = v0 ? v0.dts : a0 ? a0.pts : 0;
    if (v0 && a0 && !live) base = Math.min(base, closest(a0.pts, base));
    return {
      init: initSegment(video, audio), ext: video ? 'mp4' : 'm4a',
      state: {
        seq: 0, vps: video && video.vps ? hex(video.vps) : null, sps: video ? hex(video.sps) : null, pps: video ? hex(video.pps) : null, changed: false, audio, base,
        separate: !!second, gens: {}, last: {}, ends: { v: 0, a: 0 }, now: {}, next: null, gap: 3003, skipped: 0, count: {}, back: {}
      }
    };
  }

  /** back: how many of the last segments of each track prime() needs for what is still unwritten. */
  state() {
    const s = structuredClone(this.s);
    for (const track of Object.keys(s.count)) {
      const from = this.demux[track] ? this.demux[track].pending() : [];
      if (this.held && (track === 'v' || !s.separate)) from.push(this.held.n);
      if (this.rest.length && (track === 'a' || !s.separate)) from.push(this.restFrom);
      s.back[track] = from.length ? s.count[track] - Math.min(...from) + 1 : 0;
    }
    return s;
  }

  /** Seconds of picture or sound written so far, whichever is longer. */
  static seconds(state) { return Math.max(state.ends.v, state.ends.a) / 90000; }

  /** Restores what was in memory when the state was saved: segments is [{ data, gen }], the last `back` ones. */
  prime(track, segments) {
    const keep = structuredClone(this.s);
    this.s.count[track] -= segments.length;
    this.s.next = null;
    this.s.ends = { v: 0, a: 0 }; // or everything would count as already written
    for (const s of segments) this.push(track, s.data, s.gen);
    this.s = keep;
  }

  /** One segment in, the finished fragments out. gen names the stretch it belongs to. */
  push(track, u8, gen) {
    const out = [];
    if (this.s.now[track] !== undefined && this.s.now[track] !== gen) this.endGen(track, out);
    this.s.now[track] = gen;
    const n = this.s.count[track] = (this.s.count[track] || 0) + 1;
    let list;
    if (looksLikeTs(u8)) {
      const d = this.demux[track] = this.demux[track] || new Demuxer(this.s.separate ? { [track]: true } : { v: !!this.s.sps, a: !!this.s.audio });
      list = d.push(u8, n);
    } else list = [{ ...packedPes(u8), n }];
    this.convert(list, track, gen, out);
    return concat(out);
  }

  finish() {
    const out = [];
    for (const track of ['v', 'a']) this.endGen(track, out);
    return concat(out);
  }

  endGen(track, out) {
    const d = this.demux[track];
    if (d) this.convert(d.flush(), track, this.s.now[track], out);
    if (this.held && (track === 'v' || !this.s.separate)) this.pictures([], out, true);
    this.rest = track === 'a' || !this.s.separate ? new Uint8Array(0) : this.rest;
    delete this.demux[track];
  }

  /** Stream time -> file time. */
  place(ts, track, gen) {
    const { gens } = this.s;
    if (!gens[gen]) {
      const first = !Object.keys(gens).length;
      gens[gen] = { base: first ? closest(this.s.base, ts) : ts, at: Math.max(this.s.ends.v, this.s.ends.a) };
      for (const old of Object.keys(gens).slice(0, -3)) delete gens[old];
      this.s.last = {};
    }
    const g = gens[gen];
    let x = closest(ts, this.s.last[track] ?? g.base);
    // A clock that jumps without any announcement: carry on where the file is.
    if (!this.s.separate && this.s.last[track] !== undefined && (x < this.s.last[track] - 5 * 90000 || x > this.s.last[track] + 120 * 90000)) {
      g.base = x = ts;
      g.at = Math.max(this.s.ends.v, this.s.ends.a);
      this.s.last = {};
    }
    this.s.last[track] = x;
    return g.at + x - g.base;
  }

  convert(list, track, gen, out) {
    const pictures = [];
    const sound = [];
    for (const pes of list) (pes.track === 'v' ? pictures : sound).push(pes);
    if (pictures.length) this.pictures(pictures.flatMap(p => this.units(p, gen)), out);
    if (sound.length) this.sound(sound, gen, out);
  }

  units(pes, gen) {
    if (pes.dts === null) return [];
    const at = Math.round(this.place(pes.dts, 'v', gen));
    const cts = Math.round(closest(pes.pts, pes.dts) - pes.dts);
    const { vps, sps, pps } = this.s;
    return accessUnits(pes.data, pes.rai, !!vps).map((u, i) => {
      const others = u.sets.filter(n => ![vps, sps, pps].includes(hex(n)));
      if (others.length) this.s.changed = true;
      // The parameter sets in the header are enough until an advert brings its own.
      const nals = this.s.changed ? u.nals : u.nals.filter(n => (vps ? !isHevcSet(hevcType(n)) : ![7, 8].includes(n[0] & 31)));
      const parts = nals.flatMap(n => [bytes(u32(n.length)), n]);
      return { at: at + i * this.s.gap, cts, key: u.key, n: pes.n, parts, size: parts.reduce((s, p) => s + p.length, 0) };
    });
  }

  pictures(units, out, last = false) {
    const list = this.held ? [this.held, ...units] : units;
    this.held = last || !list.length ? null : list.pop();
    if (this.held) this.held.parts = this.held.parts.map(p => p.slice());
    let run = [];
    const emit = () => { if (run.length) out.push(...fragment(++this.s.seq, 1, run[0].at, run)); run = []; };
    list.forEach((u, i) => {
      const next = list[i + 1] || this.held;
      if (u.at < this.s.ends.v) { u.cts += u.at - this.s.ends.v; u.at = this.s.ends.v; }
      if (next && next.at <= u.at) { next.cts += next.at - u.at - 1; next.at = u.at + 1; }
      u.dur = next ? next.at - u.at : this.s.gap;
      if (next && u.dur < 90000) this.s.gap = u.dur;
      if (u.key) emit();
      run.push(u);
      this.s.ends.v = u.at + u.dur;
    });
    emit();
  }

  sound(list, gen, out) {
    const { audio } = this.s;
    let run = [], at = 0;
    const emit = () => { if (run.length) out.push(...fragment(++this.s.seq, 2, at, run)); run = []; };
    for (const pes of list) {
      const joined = this.rest.length ? concat([this.rest, pes.data]) : pes.data;
      const { frames, rest } = soundFrames(joined, !!audio.dolby);
      const own = this.rest.length; // frames from here on follow this packet's own time stamp
      if (frames.length || !own) this.restFrom = pes.n;
      this.rest = rest;
      let pos = null;
      for (const f of frames) {
        if (f.at >= own && pos === null && pes.pts !== null) pos = Math.round((this.place(pes.pts, 'a', gen) * audio.rate) / 90000);
        // An advert with another kind of sound cannot go into the same track.
        if (!sameSound(f.cfg, audio)) { this.s.skipped++; continue; }
        let t = pos === null ? this.s.next ?? 0 : pos;
        if (pos !== null) pos += f.samples;
        const { next } = this.s;
        if (t < -f.samples / 2) continue;           // before the start of the file
        t = Math.max(0, t);
        if (next !== null) {
          if (t < next - f.samples) continue;       // already have this moment
          if (t <= next + f.samples) t = next;      // the usual rounding differences
        }
        if (run.length && t !== at + run.reduce((s, x) => s + x.dur, 0)) emit();
        if (!run.length) at = t;
        run.push({ parts: [f.data], size: f.data.length, dur: f.samples });
        this.s.next = t + f.samples;
        this.s.ends.a = (this.s.next * 90000) / audio.rate;
      }
    }
    emit();
  }
}
