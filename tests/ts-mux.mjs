// Test helper: turns the recorded MP4 clips into MPEG-TS segments, as HLS servers send them.
import fs from 'node:fs';
import { crc32mpeg } from '../lib/ts.js';
import { readBoxes } from '../lib/mp4.js';

/** Samples of a fragmented MP4 with one track: { samples: [{ data, dts, cts, dur, key }], scale, config } */
export function samplesOf(u8) {
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const at = t => Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength).indexOf(t);
  const mdhd = at('mdhd') + 4;
  const scale = dv.getUint32(mdhd + 4 + (u8[mdhd] === 1 ? 16 : 8));
  const trex = at('trex') + 4;
  const defDur = trex > 4 ? dv.getUint32(trex + 12) : 0, defSize = trex > 4 ? dv.getUint32(trex + 16) : 0;
  const samples = [];
  const top = readBoxes(u8);
  for (const moof of top.filter(b => b.type === 'moof')) {
    for (const traf of readBoxes(u8, moof.start + 8, moof.end).filter(b => b.type === 'traf')) {
      const kids = readBoxes(u8, traf.start + 8, traf.end);
      const tfhd = kids.find(b => b.type === 'tfhd'), tfdt = kids.find(b => b.type === 'tfdt');
      const id = dv.getUint32(tfhd.start + 12);
      const hf = dv.getUint32(tfhd.start + 8) & 0xffffff;
      let p = tfhd.start + 16, base = moof.start, dur = defDur, size = defSize, flags = 0;
      if (hf & 1) { base = Number(dv.getBigUint64(p)); p += 8; }
      if (hf & 2) p += 4;
      if (hf & 8) { dur = dv.getUint32(p); p += 4; }
      if (hf & 16) { size = dv.getUint32(p); p += 4; }
      if (hf & 32) flags = dv.getUint32(p);
      let t = u8[tfdt.start + 8] === 1 ? Number(dv.getBigUint64(tfdt.start + 12)) : dv.getUint32(tfdt.start + 12);
      for (const run of kids.filter(b => b.type === 'trun')) {
        const f = dv.getUint32(run.start + 8) & 0xffffff, n = dv.getUint32(run.start + 12);
        let q = run.start + 16, o = base, first = null;
        if (f & 1) { o = base + dv.getInt32(q); q += 4; }
        if (f & 4) { first = dv.getUint32(q); q += 4; }
        for (let i = 0; i < n; i++) {
          let d = dur, s = size, g = i === 0 && first !== null ? first : flags, c = 0;
          if (f & 0x100) { d = dv.getUint32(q); q += 4; }
          if (f & 0x200) { s = dv.getUint32(q); q += 4; }
          if (f & 0x400) { g = dv.getUint32(q); q += 4; }
          if (f & 0x800) { c = dv.getInt32(q); q += 4; }
          samples.push({ id, data: Buffer.from(u8.subarray(o, o + s)), dts: t, cts: c, dur: d, key: !(g & 0x10000) });
          t += d; o += s;
        }
      }
    }
  }
  const avc = at('avcC');
  let config = {};
  if (avc > 0) {
    let p = avc + 4 + 6;
    const spsLen = dv.getUint16(p), sps = Buffer.from(u8.subarray(p + 2, p + 2 + spsLen));
    p += 2 + spsLen + 1;
    const pps = Buffer.from(u8.subarray(p + 2, p + 2 + dv.getUint16(p)));
    config = { sps, pps };
  }
  return { samples, scale, config };
}

const RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000];
const START = Buffer.from([0, 0, 0, 1]);

export const toAnnexB = (s, c) => {
  const out = [START, Buffer.from([9, 0xf0])];
  if (s.key) out.push(START, c.sps, START, c.pps);
  for (let p = 0; p + 4 <= s.data.length;) { const n = s.data.readUInt32BE(p); out.push(START, s.data.subarray(p + 4, p + 4 + n)); p += 4 + n; }
  return Buffer.concat(out);
};
export const toAdts = (s, rate, channels = 1) => {
  const n = s.data.length + 7, r = RATES.indexOf(rate);
  return Buffer.concat([Buffer.from([0xff, 0xf1, 0x40 | (r << 2) | (channels >> 2), ((channels & 3) << 6) | (n >> 11), (n >> 3) & 255, ((n & 7) << 5) | 0x1f, 0xfc]), s.data]);
};

export class TsMuxer {
  constructor({ video = true, audio = true, audioType = 0x0f, videoType = 0x1b } = {}) { Object.assign(this, { video, audio, audioType, videoType, cc: {} }); }
  packet(pid, payload, start, rai) {
    const out = [];
    for (let o = 0; o < payload.length;) {
      const pk = Buffer.alloc(188, 0xff);
      const cc = this.cc[pid] = ((this.cc[pid] ?? -1) + 1) & 15;
      const first = start && o === 0;
      pk[0] = 0x47; pk[1] = (first ? 0x40 : 0) | (pid >> 8); pk[2] = pid & 255;
      const af = first && rai ? 2 : 0;
      const n = Math.min(184 - af, payload.length - o);
      if (n < 184) { pk[3] = 0x30 | cc; pk[4] = 183 - n; if (pk[4]) pk[5] = first && rai ? 0x40 : 0; } else pk[3] = 0x10 | cc;
      payload.copy(pk, 188 - n, o, o + n);
      o += n;
      out.push(pk);
    }
    return Buffer.concat(out);
  }
  table(pid, body) {
    const b = Buffer.from([0, ...body, 0, 0, 0, 0]);
    b.writeUInt32BE(crc32mpeg(b, 1, b.length - 4), b.length - 4);
    return this.packet(pid, Buffer.concat([b, Buffer.alloc(184 - b.length, 0xff)]), true);
  }
  tables() {
    const es = [...(this.video ? [[this.videoType, 0x100]] : []), ...(this.audio ? [[this.audioType, 0x101]] : [])].flatMap(([t, p]) => [t, 0xe0 | (p >> 8), p & 255, 0xf0, 0]);
    return Buffer.concat([this.table(0, [0, 0xb0, 13, 0, 1, 0xc1, 0, 0, 0, 1, 0xf0, 0]), this.table(0x1000, [2, 0xb0, 13 + es.length, 0, 1, 0xc1, 0, 0, 0xe1, 0, 0xf0, 0, ...es])]);
  }
  pes(video, data, pts, dts, rai) {
    const stamp = (tag, t) => { t = Math.round(((t % 2 ** 33) + 2 ** 33) % 2 ** 33); const hi = Math.floor(t / 2 ** 30), lo = t % 2 ** 30; return [(tag << 4) | (hi << 1) | 1, (lo >>> 22) & 255, ((lo >>> 14) & 254) | 1, (lo >>> 7) & 255, ((lo << 1) & 254) | 1]; };
    const both = dts !== pts;
    const t = both ? [...stamp(3, pts), ...stamp(1, dts)] : stamp(2, pts);
    const len = video ? 0 : 3 + t.length + data.length;
    return this.packet(video ? 0x100 : 0x101, Buffer.concat([Buffer.from([0, 0, 1, video ? 0xe0 : 0xc0, len >> 8, len & 255, 0x80, both ? 0xc0 : 0x80, t.length, ...t]), data]), true, rai);
  }
}

/**
 * Cuts both clips into `count` segments. offset: ticks added to every time stamp;
 * perPes: sound frames in one packet.
 */
export function makeSegments(videoFile, audioFile, { count = 4, offset = 0, muxer = new TsMuxer(), perPes = 3, seconds = 3.6, spill = 0 } = {}) {
  const V = samplesOf(new Uint8Array(fs.readFileSync(videoFile))), A = samplesOf(new Uint8Array(fs.readFileSync(audioFile)));
  const v0 = V.samples[0].dts, a0 = A.samples[0].dts;
  const segs = Array.from({ length: count }, () => ({ v: [], a: [] }));
  const slot = t => Math.min(count - 1, Math.floor((t / seconds) * count));
  for (const s of V.samples) { const t = (s.dts - v0) / V.scale; if (t < seconds) segs[slot(t)].v.push({ ...s, t: t * 90000 + offset, c: (s.cts / V.scale) * 90000 }); }
  for (const s of A.samples) { const t = (s.dts - a0) / A.scale; if (t < seconds) segs[slot(t)].a.push({ ...s, t: t * 90000 + offset }); }
  const ts = segs.map(({ v, a }) => {
    const items = [];
    if (muxer.video) {
      // spill: this many bytes of every picture go into the next packet; negative: the next
      // picture's first bytes are already in this one.
      const pics = v.map(s => toAnnexB(s, V.config)), stream = Buffer.concat(pics);
      let at = 0;
      const cuts = pics.map(p => { const c = at; at += p.length; return c && c - spill; }).concat(stream.length);
      v.forEach((s, i) => items.push([s.t, () => muxer.pes(true, stream.subarray(cuts[i], cuts[i + 1]), s.t + s.c, s.t, s.key)]));
    }
    if (muxer.audio) for (let i = 0; i < a.length; i += perPes) { const g = a.slice(i, i + perPes); items.push([g[0].t, () => muxer.pes(false, Buffer.concat(g.map(s => toAdts(s, A.scale))), g[0].t, g[0].t)]); }
    items.sort((x, y) => x[0] - y[0]);
    return Buffer.concat([muxer.tables(), ...items.map(x => x[1]())]);
  });
  return { ts, segs, V, A, seconds };
}
