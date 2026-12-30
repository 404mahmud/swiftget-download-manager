// Test helper: ordinary (not fragmented) MP4 files, and fragments that hold picture and sound together.
import fs from 'node:fs';
import { readBoxes, makeBox, concat, mergeInits, cleanInit } from '../lib/mp4.js';
import { samplesOf } from './ts-mux.mjs';

const num = (...n) => { const b = Buffer.alloc(n.length * 4); n.forEach((x, i) => b.writeUInt32BE(x >>> 0, i * 4)); return new Uint8Array(b); };
const rebuild = (u8, box, change) => makeBox(box.type, ...readBoxes(u8, box.start + 8, box.end).flatMap(b => {
  const c = change[b.type];
  if (c === null) return [];
  return [typeof c === 'function' ? c(b) : u8.slice(b.start, b.end)];
}));
export const clips = (vf, af) => [vf, af].map(f => { const u8 = new Uint8Array(fs.readFileSync(f)); const all = samplesOf(u8);
  all.samples.forEach((s, i) => { const next = all.samples[i + 1]; if (next) s.dur = next.dts - s.dts; }); // no holes, so that times can be compared
  return { ...all, init: cleanInit(u8) };
});

/** Picture and sound in chunks of `per` seconds. index: 'start' or 'end'; pad: bytes of filler after every picture chunk. */
export function plainMp4(vf, af, { per = 0.4, index = 'end', pad = 0 } = {}) {
  const [V, A] = clips(vf, af);
  const merged = mergeInits(V.init, A.init);
  const chunks = [];
  for (const [k, T] of [['v', V], ['a', A]]) {
    let cur = null;
    for (const s of T.samples) {
      const slot = Math.floor((s.dts - T.samples[0].dts) / T.scale / per);
      if (!cur || cur.slot !== slot) chunks.push(cur = { k, slot, list: [] });
      cur.list.push(s);
    }
  }
  chunks.sort((a, b) => a.slot - b.slot || (a.k === 'v' ? -1 : 1));
  const ftyp = makeBox('ftyp', new TextEncoder().encode('isom'), num(512), new TextEncoder().encode('isommp42'));
  const layout = start => {
    let at = start;
    const parts = [];
    for (const c of chunks) {
      c.at = at;
      for (const s of c.list) { parts.push(s.data); at += s.data.length; }
      if (c.k === 'v' && pad) { parts.push(new Uint8Array(pad).fill(0xaa)); at += pad; }
    }
    return concat(parts);
  };
  const moovOf = () => {
    const moov = readBoxes(merged).find(b => b.type === 'moov');
    let which = 0;
    const trak = b => {
      const T = which++ === 0 ? V : A, mine = chunks.filter(c => c.k === (T === V ? 'v' : 'a'));
      const stbl = x => rebuild(merged, x, {
        stts: () => makeBox('stts', num(0, T.samples.length, ...T.samples.flatMap(s => [1, s.dur]))),
        stsc: () => makeBox('stsc', num(0, mine.length, ...mine.flatMap((c, i) => [i + 1, c.list.length, 1]))),
        stsz: () => makeBox('stsz', num(0, 0, T.samples.length, ...T.samples.map(s => s.data.length))),
        stco: () => makeBox('stco', num(0, mine.length, ...mine.map(c => c.at)))
      });
      return rebuild(merged, b, { mdia: m => rebuild(merged, m, { minf: i => rebuild(merged, i, { stbl }) }) });
    };
    return rebuild(merged, moov, { mvex: null, trak });
  };
  let file;
  if (index === 'end') {
    const data = layout(ftyp.length + 8);
    file = concat([ftyp, makeBox('mdat', data), moovOf()]);
  } else {
    layout(0);
    const start = ftyp.length + moovOf().length + 8, data = layout(start);
    file = concat([ftyp, moovOf(), makeBox('mdat', data)]);
  }
  return { file: Buffer.from(file), V, A };
}

/** Segments whose every moof has a picture and a sound track. style: how the data is addressed. */
export function muxedFragments(vf, af, { count = 4, style = 'moof' } = {}) {
  const [V, A] = clips(vf, af);
  const init = mergeInits(V.init, A.init);
  const segs = [];
  let pos = init.length;
  for (let n = 0; n < count; n++) {
    const part = T => { const len = T.samples.at(-1).dts - T.samples[0].dts + 1; return T.samples.filter(s => Math.floor(((s.dts - T.samples[0].dts) / len) * count) === n); };
    const v = part(V), a = part(A);
    const data = concat([...v, ...a].map(s => s.data)), vlen = v.reduce((s, x) => s + x.data.length, 0);
    const traf = (id, list, offset) => {
      const tfhd = style === 'absolute' ? num(1, id, 0, pos) : num(style === 'moof' ? 0x20000 : 0, id);
      const f = style === 'follow' && id === 2 && v.length ? 0xf00 : 0xf01; // follow: sound data simply comes after the picture's
      return makeBox('traf', makeBox('tfhd', tfhd), makeBox('tfdt', num(0x01000000, 0, list[0].dts)),
        makeBox('trun', num(0x01000000 | f, list.length, ...(f & 1 ? [offset] : []), ...list.flatMap(s => [s.dur, s.data.length, s.key ? 0x02000000 : 0x01010000, s.cts]))));
    };
    const build = at => makeBox('moof', makeBox('mfhd', num(0, n + 1)), ...(v.length ? [traf(1, v, at)] : []), ...(a.length ? [traf(2, a, at + vlen)] : []));
    const seg = concat([build(build(0).length + 8), makeBox('mdat', data)]);
    segs.push({ data: Buffer.from(seg), at: pos });
    pos += seg.length;
  }
  return { init: Buffer.from(init), segs, V, A };
}
