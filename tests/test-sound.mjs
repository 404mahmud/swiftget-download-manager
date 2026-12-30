// Sound only: from fragmented and from ordinary MP4 files, compared frame by frame.
import path from 'node:path';
import { soundInit, soundFragments, readIndex, planSound, soundPiece } from '../lib/sound.js';
import { concat, inspectInit, readBoxes } from '../lib/mp4.js';
import { samplesOf } from './ts-mux.mjs';
import { plainMp4, muxedFragments } from './mp4-mux.mjs';

const MEDIA = process.argv[4];
let failures = 0;
const check = (n, ok, x = '') => { console.log(`${ok ? 'PASS' : 'FAIL'} ${n} ${x}`); if (!ok) failures++; };
const vf = path.join(MEDIA, 'video.mp4'), af = path.join(MEDIA, 'audio.mp4');
const same = (a, b, shift = 0) => a.length === b.length && a.every((x, i) => x.data.equals(b[i].data) && x.dur === b[i].dur && x.dts === b[i].dts - shift);
const fails = async (f, re) => { try { await f(); return false; } catch (e) { return re.test(e.message); } };

for (const style of ['moof', 'follow', 'absolute']) {
  const m = muxedFragments(vf, af, { style });
  const { init, from } = soundInit(m.init);
  const out = concat([init, ...m.segs.map(s => soundFragments(s.data, from, style === 'absolute' ? s.at : 0))]);
  const got = samplesOf(out).samples;
  check(`fragments, data addressed by ${style}`, same(got, m.A.samples) && got.every(s => s.id === 2) && inspectInit(init).traks.length === 1, `${got.length} of ${m.A.samples.length}`);
}
const alone = muxedFragments(vf, af);
check('nothing to take out when there is only sound', soundInit(alone.A.init).from === null);
check('no sound: clear message', await fails(() => soundInit(alone.V.init), /no sound/));

for (const o of [{ index: 'start' }, { index: 'end' }, { index: 'end', pad: 300000 }, { index: 'start', pad: 70000, per: 0.1 }]) {
  const m = plainMp4(vf, af, o);
  let fetched = 0;
  const read = async (at, n) => { fetched += n; return new Uint8Array(m.file.subarray(at, at + n)); };
  const plan = planSound(await readIndex(read, m.file.length));
  const parts = [];
  for (const [i, j] of plan.jobs.entries()) parts.push(soundPiece(plan, j, await read(j.range.offset, j.range.length), i + 1));
  const got = samplesOf(concat([plan.init, ...parts])).samples;
  check(`file, index at the ${o.index}${o.pad ? `, ${o.pad / 1000} KB of picture between` : ''}`, same(got, m.A.samples, m.A.samples[0].dts), `${plan.jobs.length} requests, ${fetched} of ${m.file.length} bytes`);
  if (o.pad === 300000) check('the picture is not fetched', fetched < m.file.length / 5);
  check('length known from the start', Math.abs(plan.seconds - m.A.samples.reduce((s, x) => s + x.dur, 0) / m.A.scale) < 0.001);
}
const noIndex = async data => readIndex(async (at, n) => new Uint8Array(data.subarray(at, at + n)), data.length);
check('other files refused', await fails(() => noIndex(Buffer.alloc(100000, 7)), /not an MP4/) && await fails(() => noIndex(Buffer.concat([alone.init, alone.segs[0].data])).then(planSound), /not an MP4/));
check('empty data', await fails(() => noIndex(Buffer.alloc(0)), /not an MP4/) && readBoxes(new Uint8Array(0)).length === 0);
console.log(failures ? `${failures} FAILED` : 'ALL PASSED');
process.exit(failures ? 1 : 0);
