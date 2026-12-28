import { pathToFileURL } from 'node:url';
const EXT = process.argv[2];
const ts = await import(pathToFileURL(EXT + '/lib/ts.js').href);
const { crc32mpeg, TsJoiner, TS_AUDIO_PID } = ts;

let failures = 0;
const check = (n, ok, x = '') => { console.log(`${ok ? 'PASS' : 'FAIL'} ${n} ${x}`); if (!ok) failures++; };

function packet(pid, payload, pusi = false, cc = 0) {
  const p = new Uint8Array(188).fill(0xff);
  p[0] = 0x47; p[1] = (pusi ? 0x40 : 0) | (pid >> 8); p[2] = pid & 0xff; p[3] = 0x10 | (cc & 15);
  p.set(payload.subarray(0, 184), 4);
  return p;
}
function section(bytes) { // bytes without CRC; returns with CRC
  const out = new Uint8Array(bytes.length + 4); out.set(bytes);
  const c = crc32mpeg(out, 0, bytes.length);
  out.set([c >>> 24, (c >>> 16) & 255, (c >>> 8) & 255, c & 255], bytes.length);
  return out;
}
function pat(pmtPid) {
  const body = [0x00, 0xb0, 13, 0, 1, 0xc1, 0, 0, 0, 1, 0xe0 | (pmtPid >> 8), pmtPid & 255];
  return packet(0, new Uint8Array([0, ...section(new Uint8Array(body))]), true);
}
function pmt(pmtPid, streams) {
  const es = streams.flatMap(s => [s.type, 0xe0 | (s.pid >> 8), s.pid & 255, 0xf0, 0]);
  const len = 9 + es.length + 4;
  const body = [0x02, 0xb0 | (len >> 8), len & 255, 0, 1, 0xc1, 0, 0, 0xe1, 0x00, 0xf0, 0, ...es];
  return packet(pmtPid, new Uint8Array([0, ...section(new Uint8Array(body))]), true);
}
const cat = list => { const o = new Uint8Array(list.reduce((s, x) => s + x.length, 0)); let i = 0; for (const x of list) { o.set(x, i); i += x.length; } return o; };

// Video segment: PAT, PMT (h264 on 0x100), 3 video packets.
const video = cat([pat(0x1000), pmt(0x1000, [{ type: 0x1b, pid: 0x100 }]), packet(0x100, new Uint8Array(184).fill(7), true), packet(0x100, new Uint8Array(184).fill(8), false, 1), packet(0x100, new Uint8Array(184).fill(9), false, 2)]);
const j = new TsJoiner(ts.streamTypeForCodecs('avc1.4d401f,mp4a.40.2'));
const vOut = j.video(video);
check('video size unchanged', vOut.length === video.length);
// find PMT in output and validate
const pmtPkt = vOut.subarray(188, 376);
const s = 5 + pmtPkt[4];
const secLen = ((pmtPkt[s + 1] & 15) << 8) | pmtPkt[s + 2];
const crcOk = crc32mpeg(pmtPkt, s, s + 3 + secLen) === 0; // CRC over section incl. CRC == 0 for MPEG-2 CRC
check('patched PMT has valid CRC', crcOk);
const esEnd = s + 3 + secLen - 4;
const entries = [];
for (let i = s + 12; i < esEnd; i += 5) entries.push({ type: pmtPkt[i], pid: ((pmtPkt[i + 1] & 31) << 8) | pmtPkt[i + 2] });
check('PMT lists video + added AAC audio', entries.length === 2 && entries[1].type === 0x0f && entries[1].pid === TS_AUDIO_PID, JSON.stringify(entries));
check('video payload untouched', vOut[2 * 188 + 4] === 7 && vOut[4 * 188 + 4] === 9);

// Packed audio: ID3 PRIV timestamp + 3 ADTS frames (44.1 kHz).
function id3(pts) {
  const owner = Buffer.from('com.apple.streaming.transportStreamTimestamp\0');
  const ts8 = Buffer.alloc(8); ts8.writeBigUInt64BE(BigInt(pts));
  const frameBody = Buffer.concat([owner, ts8]);
  const frame = Buffer.concat([Buffer.from('PRIV'), Buffer.from([0, 0, 0, frameBody.length, 0, 0]), frameBody]);
  return Buffer.concat([Buffer.from([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, frame.length]), frame]);
}
function adts(len, fill) {
  const f = Buffer.alloc(len, fill);
  f[0] = 0xff; f[1] = 0xf1; f[2] = (1 << 6) | (4 << 2); f[3] = 0x80 | ((len >> 11) & 3); f[4] = (len >> 3) & 255; f[5] = ((len & 7) << 5) | 0x1f; f[6] = 0xfc;
  return f;
}
const START = 8589934000; // near the 33-bit wrap
const frames = [adts(300, 1), adts(171, 2), adts(400, 3)];
const packed = new Uint8Array(Buffer.concat([id3(START), ...frames]));
const aOut = j.packedAudio(packed);
check('packed audio -> whole TS packets', aOut.length % 188 === 0 && aOut.length > 0, `${aOut.length / 188} packets`);
const pes = [];
let lastCc = -1, ccOk = true, pidOk = true;
for (let p = 0; p < aOut.length; p += 188) {
  const pid = ((aOut[p + 1] & 31) << 8) | aOut[p + 2];
  if (pid !== TS_AUDIO_PID) pidOk = false;
  const cc = aOut[p + 3] & 15;
  if (lastCc >= 0 && cc !== ((lastCc + 1) & 15)) ccOk = false;
  lastCc = cc;
  const afc = (aOut[p + 3] >> 4) & 3;
  const start = afc & 2 ? p + 5 + aOut[p + 4] : p + 4;
  if (aOut[p + 1] & 0x40) pes.push([]);
  pes[pes.length - 1].push(...aOut.subarray(start, p + 188));
}
check('audio on new PID with continuous counters', pidOk && ccOk);
const ptsOf = b => (b[9] >> 1 & 7) * 0x40000000 + (b[10] << 22 | (b[11] >> 1) << 15 | b[12] << 7 | b[13] >> 1);
const want = [START, START + 2090, START + 4180].map(x => x % 0x200000000);
check('PES timestamps from ID3 + frame duration (with 33-bit wrap)', pes.length === 3 && pes.every((b, i) => ptsOf(b) === want[i]), JSON.stringify(pes.map(ptsOf)));
check('AAC frames carried intact', pes.every((b, i) => Buffer.from(b.slice(14)).equals(frames[i])));

// Audio rendition in TS form: PAT/PMT + audio on PID 0x101 -> remapped.
const aTs = cat([pat(0x1000), pmt(0x1000, [{ type: 0x0f, pid: 0x101 }]), packet(0x101, new Uint8Array(184).fill(5), true), packet(0x101, new Uint8Array(184).fill(6))]);
const j2 = new TsJoiner(0x0f);
const r = j2.audioTs(aTs);
check('TS audio: only audio packets kept, renumbered', r.length === 376 && (((r[1] & 31) << 8) | r[2]) === TS_AUDIO_PID && r[4] === 5 && r[188 + 4] === 6);

console.log(failures ? `${failures} FAILED` : 'ALL PASSED');
process.exit(failures ? 1 : 0);
