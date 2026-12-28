// Hand-off pause/resume/cancel, detection log across worker restarts, and recovery
// after Chrome is killed mid-download (temp mode, direct mode, HLS in direct mode).
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { launch, sleep } from './harness.mjs';

const [EXT, WORK] = process.argv.slice(2);
const BIG = crypto.randomBytes(8 * 1024 * 1024 + 99);
const SEGS = Array.from({ length: 24 }, () => crypto.randomBytes(300 * 1024));
const sha = b => crypto.createHash('sha256').update(b).digest('hex');
let failures = 0, slow = 100, openStreams = 0;
const starts = [];
const segHits = [];
const check = (n, ok, x = '') => { console.log(`${ok ? 'PASS' : 'FAIL'} ${n} ${x}`); if (!ok) failures++; };

const server = http.createServer(async (req, res) => {
  res.setMaxListeners(0);
  const p = new URL(req.url, 'http://x').pathname;
  if (p === '/links') { res.setHeader('Content-Type', 'text/html'); return res.end('<a id=a href="/guarded/file.zip">x</a>'); }
  if (p === '/text') { res.setHeader('Content-Type', 'text/html'); return res.end('<script>fetch("/api/plain").then(r=>r.text())</script>'); }
  if (p === '/other') { res.setHeader('Content-Type', 'text/html'); return res.end('other'); }
  if (p === '/api/plain') { res.setHeader('Content-Type', 'text/plain'); return res.end('nothing here'); }
  if (p === '/s.m3u8') return res.end('#EXTM3U\n#EXT-X-TARGETDURATION:4\n' + SEGS.map((_, i) => `#EXTINF:4,\nseg${i}.ts\n`).join('') + '#EXT-X-ENDLIST\n');
  const m = /^\/seg(\d+)\.ts$/.exec(p);
  if (m) { segHits.push(+m[1]); await sleep(slow * 6); return res.end(SEGS[+m[1]]); }
  if (p.startsWith('/guarded/') && req.headers['sec-fetch-mode'] === 'cors') { res.writeHead(403); return res.end(); }
  if (p.startsWith('/guarded/') || p === '/big.bin') {
    const r = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
    let s = 0, e = BIG.length - 1;
    const h = { 'Content-Type': 'application/zip', 'Accept-Ranges': 'bytes', ETag: '"v1"', 'Last-Modified': 'Mon, 01 Jan 2024 00:00:00 GMT' };
    if (r) { s = +r[1]; e = r[2] ? +r[2] : e; h['Content-Range'] = `bytes ${s}-${e}/${BIG.length}`; }
    h['Content-Length'] = e - s + 1;
    res.writeHead(r ? 206 : 200, h);
    const body = BIG.subarray(s, e + 1);
    openStreams++;
    starts.push(s);
    res.on('close', () => openStreams--);
    for (let o = 0; o < body.length; o += 32768) {
      if (res.destroyed) return;
      const chunk = body.subarray(o, o + 32768);
      if (!res.write(chunk)) await Promise.race([new Promise(k => res.once('drain', k)), new Promise(k => res.once('close', k))]);
      if (slow) await sleep(slow);
    }
    return res.end();
  }
  res.writeHead(404); res.end();
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

let h, mgr;
const ui = cmd => h.evalIn(mgr, `chrome.runtime.sendMessage(${JSON.stringify(cmd)})`);
const get = async id => (await ui({ cmd: 'get', id })).rec;
const chromeItems = () => h.evalIn(mgr, `chrome.downloads.search({}).then(l => l.map(d => ({ id: d.id, url: d.url, state: d.state, paused: d.paused, bytes: d.bytesReceived })))`);
async function until(fn, ms = 20000) { for (let t = 0; t < ms; t += 250) { const v = await fn(); if (v) return v; await sleep(250); } return null; }
const setup = async () => { mgr = await h.open(`chrome-extension://${h.extId}/manager.html`); };
const quiet = { showDialog: false, showProgress: false, showComplete: false, notify: false, minSizeKB: 1 };

try {
  h = await launch(EXT, WORK);
  await setup();
  await ui({ cmd: 'setSettings', settings: quiet });
  const grab = async name => {
    const pg = await h.open(`${base}/links`);
    await h.evalIn(pg, `document.getElementById('a').href = '/guarded/${name}', document.getElementById('a').click(), true`);
    return until(async () => (await ui({ cmd: 'list' })).downloads.find(r => r.url.endsWith(name) && r.handoff && r.status === 'saving' && r.downloaded > 0));
  };

  // ---- hand-off controls
  let r = await grab('one.zip');
  check('handed off and progressing', !!r, r && `${r.downloaded} bytes`);
  await ui({ cmd: 'pause', id: r.id });
  await sleep(1200);
  const a = (await chromeItems()).find(d => d.id === r.chromeDownloadId); await sleep(2000);
  const b = (await chromeItems()).find(d => d.id === r.chromeDownloadId);
  check('Pause really pauses Chrome', a.paused && b.paused && a.bytes === b.bytes && (await get(r.id)).status === 'paused', `${a.bytes} -> ${b.bytes}`);
  slow = 5;
  await ui({ cmd: 'resume', id: r.id });
  const done = await until(async () => { const x = await get(r.id); return ['completed', 'error'].includes(x.status) && x; });
  check('Resume finishes it, bytes identical', done && done.status === 'completed' && sha(fs.readFileSync(done.localPath)) === sha(BIG), done && done.error || '');

  slow = 100;
  r = await grab('two.zip');
  await h.evalIn(mgr, `chrome.downloads.pause(${r.chromeDownloadId})`); await sleep(500);
  check("pausing in Chrome's own list shows as paused", (await get(r.id)).status === 'paused');
  await h.evalIn(mgr, `chrome.downloads.resume(${r.chromeDownloadId})`); await sleep(500);
  check("resuming there shows as running", (await get(r.id)).status === 'saving');
  await ui({ cmd: 'pauseAll' }); await sleep(500);
  check('Stop all includes it', (await get(r.id)).status === 'paused');
  await ui({ cmd: 'resume', id: r.id }); await sleep(500);
  await ui({ cmd: 'remove', id: r.id });
  await sleep(1500);
  check('removing it cancels Chrome\'s transfer', openStreams === 0 && !(await chromeItems()).some(d => d.url.endsWith('two.zip')), `${openStreams} open`);
  check('no partial file left', !fs.readdirSync(h.dl, { recursive: true }).some(f => /two|crdownload/.test(f)));

  r = await grab('three.zip');
  await h.evalIn(mgr, `chrome.downloads.cancel(${r.chromeDownloadId})`); await sleep(700);
  let x = await get(r.id);
  check('cancel in Chrome is explained', x.status === 'error' && /Cancelled in Chrome/.test(x.error), x.error);
  slow = 5;
  await ui({ cmd: 'resume', id: r.id });
  x = await until(async () => { const y = await get(r.id); return ['completed', 'error'].includes(y.status) && y; });
  check('Resume after that starts over in Chrome', x && x.status === 'completed' && sha(fs.readFileSync(x.localPath)) === sha(BIG), x && x.error || '');

  slow = 100;
  r = await grab('four.zip');
  slow = 5;
  await ui({ cmd: 'redownload', id: r.id });
  x = await until(async () => { const y = await get(r.id); return ['completed', 'error'].includes(y.status) && y; });
  check('Redownload while running leaves one Chrome transfer', x && x.status === 'completed' && (await chromeItems()).filter(d => d.url.endsWith('four.zip')).length === 1, x && x.error || '');

  // ---- log across worker restart
  await h.open(`${base}/text`);
  await sleep(1500);
  const tabId = await h.evalIn(mgr, `chrome.tabs.query({}).then(t => t.find(x => x.url.endsWith('/text')).id)`);
  const before = (await ui({ cmd: 'getLog', tabId })).log;
  const isSw = t => t.type === 'service_worker' && t.url.includes(h.extId);
  const sw = (await h.cdp('Target.getTargets')).targetInfos.find(isSw);
  await h.cdp('Target.closeTarget', { targetId: sw.targetId });
  const gone = await until(async () => !(await h.cdp('Target.getTargets')).targetInfos.some(t => t.targetId === sw.targetId), 5000);
  check('service worker stopped', !!gone);
  const after = (await ui({ cmd: 'getLog', tabId })).log;
  const norm = l => JSON.stringify(l.map(e => Object.entries(e).sort()));
  check('log survives the restart', before.length >= 2 && norm(after) === norm(before), `${before.length} -> ${after.length}` + (norm(after) === norm(before) ? '' : '\n' + norm(before) + '\n' + norm(after)));

  // ---- kill Chrome mid-download
  await h.evalIn(mgr, `(async () => { const d = await (await navigator.storage.getDirectory()).getDirectoryHandle('picked', { create: true });
    await (await import('/lib/idb.js')).setHandle('root', d); return true; })()`);
  const hashDirect = rel => h.evalIn(mgr, `(async () => { let d = await (await navigator.storage.getDirectory()).getDirectoryHandle('picked');
    const ps = ${JSON.stringify(rel)}.split('/').slice(1), n = ps.pop(); for (const p of ps) d = await d.getDirectoryHandle(p);
    const b = await (await (await d.getFileHandle(n)).getFile()).arrayBuffer();
    return [...new Uint8Array(await crypto.subtle.digest('SHA-256', b))].map(v => v.toString(16).padStart(2, '0')).join(''); })()`);
  const cases = [
    ['temp mode', false, { url: base + '/big.bin', filename: 'crash-temp.zip' }, BIG],
    ['direct folder', true, { url: base + '/big.bin', filename: 'crash-direct.zip' }, BIG],
    ['HLS in direct folder', true, { url: base + '/s.m3u8', type: 'hls', filename: 'crash.ts' }, Buffer.concat(SEGS)]
  ];
  for (const [label, direct, info, want] of cases) {
    slow = 150;
    await ui({ cmd: 'setSettings', settings: { directSave: direct, directFolder: direct ? 'picked' : '', checkpointMs: 1000, connections: 4 } });
    const { id } = await ui({ cmd: 'add', info: { ...info, nameLocked: true }, start: true });
    const mid = await until(async () => { const y = await get(id); return y.downloaded > 2.5e6 && (!direct || y.checkpoint) && y; });
    await sleep(1800); // let the record reach storage
    h.kill(); await h.exited; await sleep(1500);
    starts.length = 0; segHits.length = 0; slow = 0;
    h = await launch(EXT, WORK, { keep: true });
    await setup();
    const back = await get(id);
    check(`${label}: listed as paused with progress after the crash`, mid && back && back.status === 'paused' && back.downloaded > 0, back ? `${back.status}, ${back.downloaded} of ${want.length}` : 'record lost');
    if (!back) continue;
    await ui({ cmd: 'resume', id });
    const end = await until(async () => { const y = await get(id); return ['completed', 'error'].includes(y.status) && y; });
    const got = end && end.status === 'completed' ? (direct ? await hashDirect(end.localPath) : sha(fs.readFileSync(end.localPath))) : null;
    check(`${label}: resumes to a byte-identical file`, got === sha(want), end ? end.error || '' : 'timed out');
    const from = info.type ? segHits : starts;
    check(`${label}: did not start from zero`, from.length > 0 && !from.includes(0), `requests began at ${[...from].sort((p, q) => p - q).slice(0, 5).join(', ')}`);
  }
} catch (e) {
  console.log('ERROR', e.stack); failures++;
} finally {
  const noisy = h ? h.logs.filter(l => /EXCEPTION|Uncaught|TypeError|ReferenceError/i.test(l)) : [];
  if (noisy.length) console.log('--- console ---\n' + noisy.join('\n'));
  if (h) h.kill();
  console.log(failures ? `${failures} FAILED` : 'ALL PASSED');
  process.exit(failures ? 1 : 0);
}
