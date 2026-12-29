// TS -> MP4 converter and WebM joiner, checked sample by sample against the source clips.
import fs from 'node:fs';
import path from 'node:path';
import { Remuxer, parseSps } from '../lib/remux.js';
import { WebmJoiner, joinInits, readInit, readBlocks, elements, parseCues } from '../lib/webm.js';
import { concat } from '../lib/mp4.js';
import { makeSegments, samplesOf, TsMuxer, toAdts } from './ts-mux.mjs';

const [, , , , MEDIA] = process.argv;
let failures = 0;
const check = (n, ok, x = '') => { console.log(`${ok ? 'PASS' : 'FAIL'} ${n} ${x}`); if (!ok) failures++; };
const vf = path.join(MEDIA, 'video.mp4'), af = path.join(MEDIA, 'audio.mp4');
const src = makeSegments(vf, af);

function convert(parts, { gens = [], live = false, pauseAfter = [], second } = {}) {
  const plan = Remuxer.plan(parts[0], second ? second[0] : null, { live });
  if (!plan) return null;
  let r = new Remuxer(plan.state);
  const out = [plan.init];
  parts.forEach((p, i) => {
    out.push(r.push('v', p, gens[i] ?? '0'));
    if (second) out.push(r.push('a', second[i], gens[i] ?? '0'));
    if (pauseAfter.includes(i)) {
      const saved = JSON.parse(JSON.stringify(r.state()));
      r = new Remuxer(saved);
      const back = (list, t) => list.map((data, k) => ({ data, gen: gens[k] ?? '0' })).slice(0, i + 1).slice(i + 1 - (saved.back[t] || 0));
      if (saved.back.v) r.prime('v', back(parts, 'v'));
      if (second && saved.back.a) r.prime('a', back(second, 'a'));
    }
  });
  out.push(r.finish());
  const file = concat(out);
  const all = samplesOf(file).samples;
  return { file, plan, state: r.state(), v: all.filter(s => s.id === 1), a: all.filter(s => s.id === 2) };
}
const flat = k => src.segs.flatMap(s => s[k]);
const eq = (a, b) => a.length === b.length && a.every((x, i) => x.data.equals(b[i].data));
const RATE = src.A.scale;
// Steps between neighbouring samples; 0 means perfectly continuous.
const seams = l => Math.max(0, ...l.slice(1).map((s, i) => Math.abs(s.dts - l[i].dts - l[i].dur)));
const sync = (r, a = src) => { // picture against sound, compared with the source (ms)
  const v = flat('v'), s = flat('a');
  const i = Math.floor(v.length * 0.8), k = Math.floor(s.length * 0.8);
  return Math.abs((r.v[i].dts / 90 - (r.a[k].dts * 1000) / RATE) - (v[i].t - s[k].t) / 90);
};

const plain = convert(src.ts);
check('every picture kept, byte for byte', eq(plain.v, flat('v')), `${plain.v.length} of ${flat('v').length}`);
check('every sound frame kept, byte for byte', eq(plain.a, flat('a')), `${plain.a.length} of ${flat('a').length}`);
check('timeline without holes', seams(plain.v) === 0 && seams(plain.a) === 0, `${seams(plain.v)} ${seams(plain.a)}`);
check('picture and sound in sync', sync(plain) < 1, `${sync(plain).toFixed(3)} ms`);
check('key frames marked', plain.v.filter(s => s.key).length === flat('v').filter(s => s.key).length && plain.v[0].key);
check('starts at zero', plain.v[0].dts === 0 || plain.a[0].dts === 0);
check('length known', Math.abs(Remuxer.seconds(plain.state) - src.seconds) < 0.1, Remuxer.seconds(plain.state));

const cut = convert(src.ts, { pauseAfter: [0, 2] });
check('pausing between segments changes nothing', Buffer.from(cut.file).equals(Buffer.from(plain.file)));
const tiny = makeSegments(vf, af, { count: 60 }), every = [...Array(60).keys()]; // many hold one picture or none
check('pausing after every tiny segment changes nothing', Buffer.from(convert(tiny.ts, { pauseAfter: every }).file).equals(Buffer.from(convert(tiny.ts).file)));

const late = makeSegments(vf, af, { offset: 2 ** 33 - 150000 });
const w = convert(late.ts);
check('clock running over its end (after 26.5 hours)', eq(w.v, flat('v')) && eq(w.a, flat('a')) && seams(w.v) <= 1 && seams(w.a) === 0 && sync(w) < 1, `${seams(w.v)} ${seams(w.a)}`);

const odd = makeSegments(vf, af, { offset: 9e8 });
const adv = convert([...src.ts, ...odd.ts], { gens: [0, 0, 0, 0, 1, 1, 1, 1] });
const half = flat('v').length;
const gapV = adv.v[half].dts - adv.v[half - 1].dts - adv.v[half - 1].dur;
check('jump at an announced break closed', adv.v.length === 2 * half && gapV >= 0 && gapV < 4500 && adv.a.length >= 2 * flat('a').length - 1, `gap ${gapV} ticks`);
const quiet = convert([...src.ts, ...odd.ts]);
check('jump without announcement closed as well', quiet.v.length === 2 * half && quiet.v.at(-1).dts < 8 * 90000, (quiet.v.at(-1).dts / 90000).toFixed(2));

const vo = makeSegments(vf, af, { muxer: new TsMuxer({ audio: false }) }), ao = makeSegments(vf, af, { muxer: new TsMuxer({ video: false }) });
const two = convert(vo.ts, { second: ao.ts, pauseAfter: [1] });
check('separate picture and sound streams', eq(two.v, flat('v')) && eq(two.a, flat('a')) && sync(two) < 1);

// Sound as plain AAC with an ID3 time stamp.
const packed = src.segs.map(s => {
  const t = s.a[0].t, body = Buffer.concat([Buffer.from('com.apple.streaming.transportStreamTimestamp\0'), Buffer.alloc(8)]);
  body.writeBigUInt64BE(BigInt(Math.round(t)), body.length - 8);
  const frame = Buffer.concat([Buffer.from('PRIV'), Buffer.from([0, 0, 0, body.length, 0, 0]), body]);
  return Buffer.concat([Buffer.from('ID3'), Buffer.from([4, 0, 0, 0, 0, 0, frame.length]), frame, ...s.a.map(x => toAdts(x, RATE))]);
});
const pk = convert(vo.ts, { second: packed });
check('sound as packed AAC', eq(pk.a, flat('a')) && sync(pk) < 1, `${pk.a.length}`);
const radio = Remuxer.plan(packed[0], null);
const only = new Remuxer(radio.state);
const radioFile = concat([radio.init, ...packed.map(p => only.push('v', p, '0')), only.finish()]);
check('sound-only stream becomes .m4a', radio.ext === 'm4a' && eq(samplesOf(radioFile).samples, flat('a')));

for (const spill of [1, 40, 183, -1, -2, -3, -4]) {
  const s = makeSegments(vf, af, { spill }), r = convert(s.ts, { pauseAfter: [0, 2] });
  check(`pictures cut across packets (${spill})`, eq(r.v, flat('v')) && eq(r.a, flat('a')) && seams(r.v) === 0);
}
const broken = convert(makeSegments(vf, af, { perPes: 1 }).ts);
check('one sound frame per packet', eq(broken.a, flat('a')) && seams(broken.a) === 0);

// A frame that starts in one packet and ends in the next; packets of odd sizes.
const bytesA = Buffer.concat(src.segs[0].a.map(s => toAdts(s, RATE))), m = new TsMuxer({ video: false });
const chunks = [m.tables()];
for (let o = 0; o < bytesA.length; o += 500) {
  let k = 0, i = 0; while (k < o) k += src.segs[0].a[i++].data.length + 7;
  if (src.segs[0].a[i]) chunks.push(m.pes(false, bytesA.subarray(o, o + 500), src.segs[0].a[i].t, src.segs[0].a[i].t));
  else chunks.push(m.pes(false, bytesA.subarray(o, o + 500), src.segs[0].a.at(-1).t + 2000, 0));
}
const sp = Remuxer.plan(Buffer.concat(chunks), null), spr = new Remuxer(sp.state);
const spf = samplesOf(concat([sp.init, spr.push('v', Buffer.concat(chunks), '0'), spr.finish()])).samples;
check('sound frames split over packets', eq(spf, src.segs[0].a) && seams(spf) === 0, `${spf.length} of ${src.segs[0].a.length}`);

// Pictures shown in another order than they are sent (B-frames).
const mux = new TsMuxer({ audio: false }), order = [2, 5, 3, 4, 8, 6, 7, 9], pics = src.segs[0].v.slice(0, 8);
const reorder = Buffer.concat([mux.tables(), ...pics.map((s, i) => mux.pes(true, Buffer.concat([Buffer.from([0, 0, 0, 1, 9, 0xf0, 0, 0, 0, 1]), src.V.config.sps, Buffer.from([0, 0, 0, 1]), src.V.config.pps, Buffer.from([0, 0, 0, 1]), s.data.subarray(4)]), order[i] * 3000, i * 3000))]);
const br = convert([reorder]);
check('display order of B-frames kept', br.v.map(s => (s.dts + s.cts) / 3000).join() === order.join(), br.v.map(s => (s.dts + s.cts) / 3000).join());

check('Dolby sound: stays .ts', Remuxer.plan(makeSegments(vf, af, { muxer: new TsMuxer({ audioType: 0x81 }) }).ts[0], null) === null);
check('other picture formats: stay .ts', Remuxer.plan(makeSegments(vf, af, { muxer: new TsMuxer({ videoType: 0x24 }) }).ts[0], null) === null);
check('unknown data: stays as it is', Remuxer.plan(new Uint8Array(5000).fill(7), null) === null);
// 1920x1080 High profile with cropping, taken from the H.264 specification's rules.
const hd = parseSps(Uint8Array.from([0x67, 0x64, 0x00, 0x28, 0xac, 0xd9, 0x40, 0x78, 0x02, 0x27, 0xe5, 0xc0, 0x44, 0x00, 0x00, 0x03, 0x00, 0x04, 0x00, 0x00, 0x03, 0x00, 0xf0, 0x3c, 0x60, 0xc6, 0x58]));
check('size read from a 1080p header', hd.width === 1920 && hd.height === 1080, JSON.stringify(hd));
const small = parseSps(src.V.config.sps);
check('size read from the clip', small.width === 320 && small.height === 180, JSON.stringify(small));

// ---------------------------------------------------------------- WebM
export function webmParts(file) {
  const u8 = new Uint8Array(fs.readFileSync(file));
  const seg = elements(u8).find(e => e.id === 0x18538067);
  const clusters = elements(u8, seg.from, u8.length).filter(e => e.id === 0x1f43b675);
  return { init: u8.slice(0, clusters[0].start), segs: clusters.map(c => u8.slice(c.start, c.to)) };
}
const WV = webmParts(path.join(MEDIA, 'video.webm')), WA = webmParts(path.join(MEDIA, 'audio.webm'));
const joined = joinInits(WV.init, WA.init);
const jobs = [...WV.segs.map((d, i) => ({ t: 'v', d, at: i / WV.segs.length })), ...WA.segs.map((d, i) => ({ t: 'a', d, at: i / WA.segs.length + 1e-6 }))].sort((a, b) => a.at - b.at);
for (const t of ['v', 'a']) jobs.findLast(j => j.t === t).last = true;
function join(pauseAt = -1) {
  let j = new WebmJoiner(joined.state);
  const out = [joined.init];
  let size = joined.init.length;
  for (let i = 0; i < jobs.length;) {
    const b = j.push(jobs[i].t, jobs[i].d, i, !!jobs[i].last, size);
    out.push(b); size += b.length;
    const next = j.safe;
    if (i === pauseAt) { j = new WebmJoiner(JSON.parse(JSON.stringify(j.state()))); pauseAt = -1; i = next; } else i++;
  }
  const { tail, patches } = j.finish(size);
  const file = concat([...out, tail]);
  for (const p of patches) file.set(p.bytes, p.at);
  return { file, j };
}
const wj = join();
const info = readInit(wj.file);
check('WebM: one file with both tracks', info.tracks.length === 2 && info.tracks.map(t => `${t.number}/${t.type}`).join() === '1/1,2/2', `${WV.segs.length}+${WA.segs.length} clusters`);
const src1 = (p, n) => { const i = readInit(p.init); return p.segs.flatMap(s => readBlocks(s, i.tracks[0].number, i.scale)); };
const bv = readBlocks(wj.file, 1, 1e6), ba = readBlocks(wj.file, 2, 1e6), sv = src1(WV), sa = src1(WA);
const eqb = (a, b) => a.length === b.length && a.every((x, i) => Buffer.from(x.data).equals(Buffer.from(b[i].data)) && x.key === b[i].key);
check('WebM: nothing lost or changed', eqb(bv, sv) && eqb(ba, sa), `${bv.length}/${sv.length} ${ba.length}/${sa.length}`);
const base = Math.min(sv[0].time, sa[0].time);
check('WebM: times kept', bv.every((b, i) => b.time === sv[i].time - base) && ba.every((b, i) => b.time === sa[i].time - base));
const top = elements(wj.file), segm = top.find(e => e.id === 0x18538067);
check('WebM: complete structure', top.length === 2 && !segm.cut && segm.to === wj.file.length);
const cuesEl = elements(wj.file, segm.from, segm.to).find(e => e.id === 0x1c53bb6b);
const cues = parseCues(wj.file.slice(cuesEl.start, cuesEl.to), segm.from);
check('WebM: index points at key pictures', cues.length >= 3 && cues.every(c => wj.file[c.offset] === 0x1f && wj.file[c.offset + 1] === 0x43), `${cues.length} entries`);
check('WebM: pausing anywhere loses nothing', jobs.every((_, i) => i === jobs.length - 1 || (() => { const f = join(i).file; return eqb(readBlocks(f, 1, 1e6), sv) && eqb(readBlocks(f, 2, 1e6), sa); })()));
console.log(failures ? `${failures} FAILED` : 'ALL PASSED');
process.exit(failures ? 1 : 0);
