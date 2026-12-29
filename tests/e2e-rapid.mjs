// Pausing and resuming in quick succession, at every moment of a start, must never harm the file.
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { launch, sleep } from './harness.mjs';

const [EXT, WORK] = process.argv.slice(2);
const DATA = crypto.randomBytes(1200 * 1024);
const SEG = Array.from({ length: 6 }, () => crypto.randomBytes(60000));
const server = http.createServer(async (req, res) => {
  const p = new URL(req.url, 'http://x').pathname, m = /^\/s(\d)\.ts$/.exec(p);
  if (p === '/v.m3u8') return res.end(`#EXTM3U\n#EXT-X-TARGETDURATION:2\n${SEG.map((_, i) => `#EXTINF:2,\ns${i}.ts\n`).join('')}#EXT-X-ENDLIST\n`);
  await sleep(40);
  if (m) return res.end(SEG[m[1]]);
  const r = /bytes=(\d+)-(\d*)/.exec(req.headers.range || ''), s = r ? +r[1] : 0, e = r && r[2] ? +r[2] : DATA.length - 1;
  res.writeHead(r ? 206 : 200, { 'Content-Type': 'application/octet-stream', 'Accept-Ranges': 'bytes', 'Content-Length': e - s + 1, ...(r ? { 'Content-Range': `bytes ${s}-${e}/${DATA.length}` } : {}) });
  for (let o = s; o <= e && !res.destroyed; o += 32768) { res.write(DATA.subarray(o, Math.min(o + 32768, e + 1))); await sleep(25); }
  res.end();
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const B = `http://127.0.0.1:${server.address().port}`;
let failures = 0;
const check = (n, ok, x = '') => { console.log(`${ok ? 'PASS' : 'FAIL'} ${n} ${x}`); if (!ok) failures++; };
const h = await launch(EXT, WORK);
try {
  const m = await h.open(`chrome-extension://${h.extId}/manager.html`);
  const ui = msg => h.evalIn(m, `chrome.runtime.sendMessage(${JSON.stringify(msg)})`);
  await ui({ cmd: 'setSettings', settings: { showDialog: false, showProgress: false, showComplete: false, notifications: false, maxActive: 8, connections: 3 } });
  // Runs inside the page, so the gaps between the commands are really short.
  const run = info => h.evalIn(m, `(async () => {
    const say = x => chrome.runtime.sendMessage(x), nap = ms => new Promise(r => setTimeout(r, ms));
    const list = await Promise.all([0, 1, 2, 3, 4, 5].map(async k => {
      const { id } = await say({ cmd: 'add', info: { ...${JSON.stringify(info)}, filename: 'f' + k + ${JSON.stringify(info.type ? '.ts' : '.bin')} } });
      for (let i = 0; i < 8; i++) {
        await nap(k * 9 + i * 5);
        const paused = say({ cmd: 'pause', id });
        if (k % 2) await paused; else await nap(k);
        await say({ cmd: 'resume', id });
      }
      await nap(300); await say({ cmd: 'resume', id });
      return id;
    }));
    const out = [];
    for (const id of list) for (let i = 0; i < 100; i++) { const { rec } = await say({ cmd: 'get', id }); if (['completed', 'error'].includes(rec.status) || i === 99) { out.push(rec); break; } await nap(200); }
    return out;
  })()`);
  for (const [name, info, want] of [['file', { url: `${B}/a.bin` }, DATA], ['stream', { url: `${B}/v.m3u8`, type: 'hls' }, Buffer.concat(SEG)]]) {
    const recs = await run(info);
    const bad = recs.filter(r => r.status !== 'completed' || !fs.readFileSync(r.localPath).equals(want));
    check(`${name}: 6 downloads, 8 quick pauses each, all right`, !bad.length, bad.map(r => `${r.filename} ${r.status} ${r.error || ''} ${r.downloaded}`).join(' | '));
  }
} catch (e) { console.log('ERROR', e.stack); failures++; }
h.kill(); server.close(); server.closeAllConnections();
console.log(failures ? `${failures} FAILED` : 'ALL PASSED');
process.exit(failures ? 1 : 0);
