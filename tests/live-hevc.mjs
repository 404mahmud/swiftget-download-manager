// Manual check with Apple's public test stream: real HEVC, AC-3 and E-AC-3 samples are put
// into .ts, converted back and compared with the original. Needs internet.
// node tests/live-hevc.mjs [folder for the converted files]
import fs from 'node:fs';
import path from 'node:path';
import { Remuxer } from '../lib/remux.js';
import { concat } from '../lib/mp4.js';
import { samplesOf, TsMuxer } from './ts-mux.mjs';

const OUT = process.argv[2];
const MASTER = 'https://devstreaming-cdn.apple.com/videos/streaming/examples/bipbop_adv_example_hevc/master.m3u8';
let failures = 0;
const check = (n, ok, x = '') => { console.log(`${ok ? 'PASS' : 'FAIL'} ${n} ${x}`); if (!ok) failures++; };
const text = async u => (await fetch(u)).text();
const part = async (u, range) => { // "length@offset"
  const [n, o = 0] = (range || '').split('@').map(Number);
  return Buffer.from(await (await fetch(u, range ? { headers: { Range: `bytes=${o}-${o + n - 1}` } } : {})).arrayBuffer());
};
const START = Buffer.from([0, 0, 0, 1]);
const box = (f, name) => { const b = Buffer.from(f), i = b.indexOf(name); return i < 0 ? null : b.subarray(i + 4, i - 4 + b.readUInt32BE(i - 4)); };

async function clip(url) {
  const lines = (await text(url)).split(/\r?\n/);
  const map = /URI="([^"]+)"(?:,BYTERANGE="([^"]+)")?/.exec(lines.find(l => l.startsWith('#EXT-X-MAP')));
  const at = lines.findIndex(l => l.startsWith('#EXTINF'));
  const range = (/^#EXT-X-BYTERANGE:(.+)$/m.exec(lines.slice(at, at + 3).join('\n')) || [])[1];
  const name = lines.slice(at + 1).find(l => l && !l.startsWith('#'));
  const [init, seg] = await Promise.all([part(new URL(map[1], url), map[2]), part(new URL(name, url), range)]);
  const all = samplesOf(new Uint8Array(Buffer.concat([init, seg])));
  return { init, scale: all.scale, samples: all.samples.filter(s => s.id === all.samples[0].id) }; // without the caption track
}
function hevcSets(init) { // parameter sets of the hvcC box
  const b = box(init, 'hvcC'), sets = [];
  for (let i = 0, p = 23; i < b[22]; i++) {
    let n = b.readUInt16BE(p + 1);
    for (p += 3; n--;) { const len = b.readUInt16BE(p); sets.push(b.subarray(p + 2, p + 2 + len)); p += 2 + len; }
  }
  return sets;
}
const nals = d => { const l = []; for (let p = 0; p + 4 <= d.length;) { const n = d.readUInt32BE(p); l.push(d.subarray(p + 4, p + 4 + n)); p += 4 + n; } return l; };

// The 32 compatibility flags of hvcC; this stream has them in reverse order.
const flags = b => [...b.readUInt32BE(2).toString(2).padStart(32, '0')].filter(x => x === '1').length + ':' + Math.min(...[b.readUInt32BE(2).toString(2).padStart(32, '0')].flatMap(s => [s.indexOf('1'), 31 - s.lastIndexOf('1')]));

const master = await text(MASTER);
const uri = re => new URL(re.exec(master)[1], MASTER).href;
const hevc = /#EXT-X-STREAM-INF:[^\n]*CODECS="hvc1[^\n]*RESOLUTION=(\d+)x(\d+)[^\n]*\n([^\n#]+)/.exec(master);
const [V, A2, A3] = await Promise.all([clip(new URL(hevc[3].trim(), MASTER).href), clip(uri(/GROUP-ID="a2"[^\n]*URI="([^"]+)"/)), clip(uri(/GROUP-ID="a3"[^\n]*URI="([^"]+)"/))]);

for (const [label, type, A, name] of [['AC-3', 0x81, A2, 'dac3'], ['E-AC-3', 0x87, A3, 'dec3']]) {
  const m = new TsMuxer({ audioType: type, videoType: 0x24 }), sets = hevcSets(V.init), units = [];
  const t = (x, scale) => Math.round((x * 90000) / scale);
  for (const s of V.samples) units.push({ t: t(s.dts, V.scale), f: () => m.pes(true, Buffer.concat([START, Buffer.from([0x46, 1, 0x50]), ...(s.key ? sets : []).flatMap(x => [START, x]), ...nals(s.data).flatMap(x => [START, x])]), t(s.dts + s.cts, V.scale) + 9000, t(s.dts, V.scale) + 9000, s.key) });
  for (const s of A.samples) units.push({ t: t(s.dts, A.scale), f: () => m.pes(false, s.data, t(s.dts, A.scale) + 9000, t(s.dts, A.scale) + 9000) });
  units.sort((a, b) => a.t - b.t);
  const ts = Buffer.concat([m.tables(), ...units.map(u => u.f())]);
  const plan = Remuxer.plan(ts, null, { live: false });
  if (!plan) { check(`HEVC and ${label}: converted`, false, 'no plan'); continue; }
  const r = new Remuxer(plan.state), file = Buffer.from(concat([plan.init, r.push('v', ts, '0'), r.finish()]));
  const all = samplesOf(new Uint8Array(file)).samples, v = all.filter(s => s.id === 1), a = all.filter(s => s.id === 2);
  const slices = d => Buffer.concat(nals(d).filter(n => ((n[0] >> 1) & 63) < 32)); // pictures without their extra information
  check(`HEVC with ${label}: every picture`, v.length === V.samples.length && v.every((s, i) => slices(s.data).equals(slices(V.samples[i].data)) && s.key === V.samples[i].key), `${v.length} of ${V.samples.length}, ${hevc[1]}x${hevc[2]}`);
  check(`HEVC with ${label}: display order`, v.every((s, i) => Math.abs((s.dts + s.cts - v[0].dts - v[0].cts) - t(V.samples[i].dts + V.samples[i].cts - V.samples[0].dts - V.samples[0].cts, V.scale)) <= 2));
  check(`${label}: every sound frame`, a.length === A.samples.length && a.every((s, i) => s.data.equals(A.samples[i].data)), `${a.length} of ${A.samples.length}`);
  // Apple's boxes give another data rate than the frames have, so that part is compared with the frames.
  const kbit = Math.round((A.samples[0].data.length * 8 * 48000) / 1536 / 1000);
  const mine = box(file, name), real = box(A.init, name);
  const rate = name === 'dac3' ? [32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384, 448, 512, 576, 640][((mine[1] & 3) << 3) | (mine[2] >> 5)] : mine.readUInt16BE(0) >> 3;
  const rest = b => { const c = Buffer.from(b); if (name === 'dac3') { c[1] &= 0xfc; c[2] &= 0x1f; } else c.writeUInt16BE(c.readUInt16BE(0) & 7, 0); return c.toString('hex'); };
  check(`${label}: description as Apple writes it, true data rate`, rest(mine) === rest(real) && rate === kbit, `${mine.toString('hex')} ${real.toString('hex')} ${rate} of ${kbit} kbit/s`);
  const [h1, h2] = [box(file, 'hvcC'), box(V.init, 'hvcC')];
  check('HEVC: profile, level and format as Apple writes them', h1[1] === h2[1] && h1.subarray(6, 13).equals(h2.subarray(6, 13)) && flags(h1) === flags(h2) && h1.subarray(16, 19).equals(h2.subarray(16, 19)), `${h1.subarray(0, 23).toString('hex')} ${h2.subarray(0, 23).toString('hex')}`);
  if (OUT) fs.writeFileSync(path.join(OUT, `hevc-${name}.mp4`), file);
}
console.log(failures ? `${failures} FAILED` : 'ALL PASSED');
process.exit(failures ? 1 : 0);
