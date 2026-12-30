// Runs the real offscreen engine in Node with mocked chrome/OPFS against a local server.
import http from 'node:http';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';

const EXT = process.argv[2];

// ---------------- mocks
const files = new Map();      // id -> Buffer
const events = [];
const waiters = [];
let listener = null;
globalThis.self = { addEventListener() {} };
globalThis.chrome = {
  runtime: {
    sendMessage: async m => { events.push(m); waiters.forEach(w => w(m)); },
    onMessage: { addListener: fn => { listener = fn; } }
  }
};
class FakeWorker {
  constructor() {}
  postMessage(msg, transfer) {
    msg = structuredClone(msg, { transfer: transfer || [] });   // detaches like a real worker
    setImmediate(() => {
      const { op, id, reqId } = msg;
      let result;
      if (op === 'open') { if (!files.has(id)) files.set(id, Buffer.alloc(0)); result = { size: files.get(id).length }; }
      else if (op === 'close') { result = files.has(id) ? files.get(id).length : null; }
      else if (op === 'write') {
        const data = Buffer.from(msg.buf);
        let f = files.get(id);
        if (f.length < msg.at + data.length) { const n = Buffer.alloc(msg.at + data.length); f.copy(n); f = n; }
        data.copy(f, msg.at); files.set(id, f); return;
      } else if (op === 'truncate') { const f = files.get(id) || Buffer.alloc(0); files.set(id, f.subarray(0, msg.size)); }
      else if (op === 'delete') files.delete(id);
      this.onmessage({ data: { reqId, ok: true, result } });
    });
  }
}
globalThis.Worker = FakeWorker;
Object.defineProperty(globalThis.navigator, 'storage', {
  value: { getDirectory: async () => ({ getFileHandle: async name => ({ getFile: async () => new File([files.get(name.replace('.part', ''))], name) }) }) }
});

await import(pathToFileURL(EXT + '/offscreen.js').href);
const call = msg => new Promise(r => listener({ target: 'engine', ...msg }, {}, r));
const waitFor = pred => new Promise(r => { const ev = events.find(pred); if (ev) return r(ev); waiters.push(m => pred(m) && r(m)); });

// ---------------- server
const BIG = crypto.randomBytes(12 * 1024 * 1024 + 12345);
const key = crypto.randomBytes(16);
const segs = Array.from({ length: 7 }, (_, i) => crypto.randomBytes(100000 + i * 777));
const iv = i => { const b = Buffer.alloc(16); b.writeUInt32BE(i, 12); return b; };
const enc = segs.map((s, i) => { const c = crypto.createCipheriv('aes-128-cbc', key, iv(i)); return Buffer.concat([c.update(s), c.final()]); });
let rangeRequests = 0;
const { crc32mpeg } = await import(pathToFileURL(EXT + '/lib/ts.js').href);
function pkt(pid, payload, pusi) { const p = Buffer.alloc(188, 0xff); p[0] = 0x47; p[1] = (pusi ? 0x40 : 0) | (pid >> 8); p[2] = pid & 255; p[3] = 0x10; Buffer.from(payload).copy(p, 4); return p; }
function sec(body) { const b = Buffer.from(body); const c = crc32mpeg(b, 0, b.length); const o = Buffer.alloc(4); o.writeUInt32BE(c); return Buffer.concat([Buffer.from([0]), b, o]); }
const TSV = Buffer.concat([
  pkt(0, sec([0, 0xb0, 13, 0, 1, 0xc1, 0, 0, 0, 1, 0xf0, 0x00]), true),
  pkt(0x1000, sec([2, 0xb0, 18, 0, 1, 0xc1, 0, 0, 0xe1, 0, 0xf0, 0, 0x1b, 0xe1, 0x00, 0xf0, 0]), true),
  pkt(0x100, [0, 0, 1, 0xe0], true), pkt(0x100, [1], false), pkt(0x100, [2], false)]);
function packedAac(pts) {
  const owner = Buffer.from('com.apple.streaming.transportStreamTimestamp\0'); const t = Buffer.alloc(8); t.writeBigUInt64BE(BigInt(pts));
  const body = Buffer.concat([owner, t]); const fr = Buffer.concat([Buffer.from('PRIV'), Buffer.from([0, 0, 0, body.length, 0, 0]), body]);
  const id3 = Buffer.concat([Buffer.from([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, fr.length]), fr]);
  const frames = [200, 210, 190].map(len => { const f = Buffer.alloc(len, 3); f[0] = 0xff; f[1] = 0xf1; f[2] = 0x50; f[3] = 0x80 | (len >> 11 & 3); f[4] = (len >> 3) & 255; f[5] = ((len & 7) << 5) | 0x1f; f[6] = 0xfc; return f; });
  return Buffer.concat([id3, ...frames]);
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/big.bin' || u.pathname === '/norange.bin') {
    const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
    let start = 0, end = BIG.length - 1, status = 200;
    if (m && u.pathname === '/big.bin') {
      rangeRequests++;
      start = +m[1]; end = m[2] ? +m[2] : BIG.length - 1; status = 206;
      res.setHeader('Content-Range', `bytes ${start}-${end}/${BIG.length}`);
    }
    res.writeHead(status, { 'Content-Length': end - start + 1, 'Content-Type': 'application/octet-stream', 'Content-Disposition': 'attachment; filename="Report 2026.bin"' });
    // trickle out in chunks so segments overlap in time
    for (let p = start; p <= end; p += 256 * 1024) {
      if (!res.write(BIG.subarray(p, Math.min(end + 1, p + 256 * 1024)))) await new Promise(r => res.once('drain', r));
      await new Promise(r => setTimeout(r, 5));
      if (res.destroyed) return;
    }
    res.end();
  } else if (u.pathname === '/master.m3u8') {
    res.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360\nlow.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720\nhigh.m3u8\n');
  } else if (u.pathname === '/high.m3u8') {
    let pl = '#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-KEY:METHOD=AES-128,URI="key.bin"\n';
    segs.forEach((_, i) => { pl += `#EXTINF:4.0,\nseg${i}.ts\n`; });
    res.end(pl + '#EXT-X-ENDLIST\n');
  } else if (u.pathname === '/key.bin') res.end(key);
  else if (/^\/seg\d+\.ts$/.test(u.pathname)) {
    const i = +u.pathname.match(/\d+/)[0];
    await new Promise(r => setTimeout(r, 20 * (7 - i)));   // out-of-order completion
    res.end(enc[i]);
  } else if (u.pathname === '/tsmaster.m3u8') {
    res.end('#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="en",DEFAULT=YES,URI="tsaudio.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=500000,CODECS="avc1.42e01e,mp4a.40.2",AUDIO="a"\ntsvideo.m3u8\n');
  } else if (u.pathname === '/tsvideo.m3u8') {
    res.end('#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\nv0.ts\n#EXTINF:2,\nv1.ts\n#EXT-X-ENDLIST\n');
  } else if (u.pathname === '/tsaudio.m3u8') {
    res.end('#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\na0.aac\n#EXTINF:2,\na1.aac\n#EXT-X-ENDLIST\n');
  } else if (/^\/v\d\.ts$/.test(u.pathname)) {
    res.end(TSV);
  } else if (/^\/a(\d)\.aac$/.test(u.pathname)) {
    res.end(packedAac(+u.pathname[2] * 180000));
  } else { res.writeHead(404); res.end(); }
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

let failures = 0;
const check = (name, ok, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${extra}`); if (!ok) failures++; };
const rec = (id, url, more = {}) => ({ id, url, type: 'http', connections: 8, downloaded: 0, size: null, segments: [], resumable: null, ...more });

// 1. multi-connection download
await call({ cmd: 'start', rec: rec('a', base + '/big.bin'), opts: { retries: 2 } });
const doneA = await waitFor(m => m.id === 'a' && (m.type === 'complete' || m.type === 'failed'));
const progA = events.filter(m => m.id === 'a' && m.type === 'progress').pop();
check('segmented download completes', doneA.type === 'complete', doneA.error || '');
check('bytes identical', files.has('a') && Buffer.compare(files.get('a'), BIG) === 0);
check('used multiple connections', progA.patch.segments.length >= 8, `(${progA.patch.segments.length} parts, ${rangeRequests} range requests)`);
check('server filename picked up', events.some(m => m.id === 'a' && m.patch && m.patch.serverFilename === 'Report 2026.bin'));

// 2. pause and resume
await call({ cmd: 'start', rec: rec('b', base + '/big.bin'), opts: { speedLimitKB: 6000 } }); // limited, so it cannot finish before the pause
await new Promise(r => setTimeout(r, 400));
const paused = await call({ cmd: 'pause', id: 'b' });
const st = paused.state;
check('pause returns resumable state', st && st.resumable && st.segments.length > 1 && st.downloaded > 0 && st.downloaded < BIG.length, `(${st && st.downloaded} bytes)`);
await call({ cmd: 'start', rec: rec('b', base + '/big.bin', st), opts: { speedLimitKB: 0 } });
const doneB = await waitFor(m => m.id === 'b' && (m.type === 'complete' || m.type === 'failed'));
check('resumed download completes', doneB.type === 'complete', doneB.error || '');
check('resumed bytes identical', Buffer.compare(files.get('b'), BIG) === 0);

// 3. server without range support
await call({ cmd: 'start', rec: rec('c', base + '/norange.bin'), opts: {} });
const doneC = await waitFor(m => m.id === 'c' && (m.type === 'complete' || m.type === 'failed'));
const progC = events.filter(m => m.id === 'c' && m.type === 'progress').pop();
check('non-resumable download completes', doneC.type === 'complete' && Buffer.compare(files.get('c'), BIG) === 0, doneC.error || '');
check('non-resumable flagged', progC.patch.resumable === false);

// 4. probe
const pr = await call({ cmd: 'probe', url: base + '/big.bin' });
check('probe http', pr.size === BIG.length && pr.resumable && pr.filename === 'Report 2026.bin', JSON.stringify(pr));
const pm = await call({ cmd: 'probe', url: base + '/master.m3u8', type: 'hls' });
check('probe hls master', pm.master && pm.variants.length === 2 && pm.variants[0].url.endsWith('high.m3u8'), pm.variants && pm.variants.map(v => v.label).join(', '));

// 5. HLS with AES-128
await call({ cmd: 'start', rec: { ...rec('d', base + '/master.m3u8'), type: 'hls', hls: { total: 0, done: 0, written: 0 } }, opts: {} });
const doneD = await waitFor(m => m.id === 'd' && (m.type === 'complete' || m.type === 'failed'));
check('hls download completes', doneD.type === 'complete', doneD.error || '');
check('hls decrypted + ordered', Buffer.compare(files.get('d'), Buffer.concat(segs)) === 0);

// 5b. HLS TS video + separate packed-AAC audio rendition gets joined into one TS
{
  const tsHits = [];
  server.on('request', () => {});
  await call({ cmd: 'start', rec: { ...rec('t', base + '/tsmaster.m3u8'), type: 'hls', hls: { total: 0, done: 0, written: 0 } }, opts: {} });
  const doneT = await waitFor(m => m.id === 't' && (m.type === 'complete' || m.type === 'failed'));
  check('hls TS + separate audio completes', doneT.type === 'complete', doneT.error || '');
  const out = files.get('t') || Buffer.alloc(0);
  let audioPkts = 0, videoPkts = 0, pmtHasAudio = false;
  for (let p = 0; p + 188 <= out.length; p += 188) {
    const pid = ((out[p + 1] & 31) << 8) | out[p + 2];
    if (pid === 0x1fe1) audioPkts++;
    if (pid === 0x100) videoPkts++;
    if (pid === 0x1000 && out.subarray(p, p + 188).indexOf(Buffer.from([0x0f, 0xff, 0xe1])) > 0) pmtHasAudio = true;
  }
  check('joined TS has video and audio packets', out.length % 188 === 0 && videoPkts === 6 && audioPkts > 0 && pmtHasAudio, `video ${videoPkts}, audio ${audioPkts}`);
  const last = events.filter(m => m.id === 't' && m.type === 'progress').pop();
  check('fixExt ts reported + joined flag', last.patch.hls.joined === true && events.some(m => m.id === 't' && m.patch && m.patch.fixExt === 'ts'));
}

// 6. 404 fails cleanly
await call({ cmd: 'start', rec: rec('e', base + '/missing.bin'), opts: {} });
const doneE = await waitFor(m => m.id === 'e' && (m.type === 'complete' || m.type === 'failed'));
check('404 reports failure', doneE.type === 'failed', doneE.error);

server.close();
console.log(failures ? `${failures} FAILED` : 'ALL PASSED');
process.exit(failures ? 1 : 0);
