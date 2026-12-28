// End-to-end: load the unpacked extension into headless Chrome, click a download
// link and verify SwiftGet captures it, downloads it segmented and saves the file.
import { spawn } from 'node:child_process';
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const [EXT, WORK] = process.argv.slice(2);
const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const prof = path.join(WORK, 'prof');
const dl = path.join(WORK, 'dl');
fs.rmSync(prof, { recursive: true, force: true });
fs.rmSync(dl, { recursive: true, force: true });
fs.mkdirSync(path.join(prof, 'Default'), { recursive: true });
fs.mkdirSync(dl, { recursive: true });
fs.writeFileSync(path.join(prof, 'Default', 'Preferences'), JSON.stringify({
  download: { default_directory: dl, prompt_for_download: false, directory_upgrade: true }
}));

// ---------------- server
const key = crypto.randomBytes(16);
const segs = Array.from({ length: 9 }, (_, i) => crypto.randomBytes(150000 + i * 1111));
const ivb = i => { const b = Buffer.alloc(16); b.writeUInt32BE(i, 12); return b; };
const enc = segs.map((x, i) => { const c = crypto.createCipheriv('aes-128-cbc', key, ivb(i)); return Buffer.concat([c.update(x), c.final()]); });
const DATA = crypto.randomBytes(6 * 1024 * 1024 + 999);
const VIDEO = crypto.randomBytes(2 * 1024 * 1024);
let ranges = 0;
function serveRange(req, res, buf, type, extra = {}) {
  const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
  let s = 0, e = buf.length - 1, status = 200;
  const h = { 'Content-Type': type, 'Accept-Ranges': 'bytes', ...extra };
  if (m) { ranges++; s = +m[1]; e = m[2] ? Math.min(+m[2], buf.length - 1) : buf.length - 1; status = 206; h['Content-Range'] = `bytes ${s}-${e}/${buf.length}`; }
  h['Content-Length'] = e - s + 1;
  res.writeHead(status, h);
  res.end(buf.subarray(s, e + 1));
}
const reqlog = [];
const t0 = Date.now();
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname.includes('archive')) {
    const ent = `${Date.now()-t0}ms ${req.headers.range||'-'} sock=${req.socket.remotePort}`;
    reqlog.push(ent);
    res.on('finish', () => reqlog.push('  done ' + ent));
    res.on('close', () => { if (!res.writableFinished) reqlog.push('  ABORTED ' + ent); });
  }
  if (u.pathname === '/page.html') {
    res.setHeader('Content-Type', 'text/html');
    res.end('<a id="l" href="/files/archive.zip">get</a><video src="/movie.mp4" muted autoplay></video>');
  } else if (u.pathname === '/files/archive.zip') {
    serveRange(req, res, DATA, 'application/zip', { 'Content-Disposition': 'attachment; filename="archive.zip"' });
  } else if (u.pathname === '/movie.mp4') {
    serveRange(req, res, VIDEO, 'video/mp4');
  } else if (u.pathname === '/hls/master.m3u8') {
    res.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360\nlow.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720\nhigh.m3u8\n');
  } else if (u.pathname === '/hls/high.m3u8') {
    let pl = '#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-KEY:METHOD=AES-128,URI="key.bin"\n';
    segs.forEach((_, i) => { pl += `#EXTINF:4.0,\nseg${i}.ts\n`; });
    res.end(pl + '#EXT-X-ENDLIST\n');
  } else if (u.pathname === '/hls/key.bin') res.end(key);
  else if (/^\/hls\/seg\d+\.ts$/.test(u.pathname)) {
    const i = +u.pathname.match(/\d+/)[0];
    setTimeout(() => res.end(enc[i]), 15 * (9 - i));
  } else { res.writeHead(404); res.end(); }
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

// ---------------- chrome over pipe
const chrome = spawn(CHROME, [
  '--headless=new', `--user-data-dir=${prof}`, '--remote-debugging-pipe', '--enable-unsafe-extension-debugging',
  '--no-first-run', '--no-default-browser-check', '--disable-features=DownloadBubble', 'about:blank'
], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
const out = chrome.stdio[3], inp = chrome.stdio[4];
let seq = 0, buf = '';
const pendingCalls = new Map();
const logs = [];
inp.on('data', d => {
  buf += d.toString();
  let i;
  while ((i = buf.indexOf('\0')) >= 0) {
    const msg = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    if (msg.id && pendingCalls.has(msg.id)) {
      const p = pendingCalls.get(msg.id); pendingCalls.delete(msg.id);
      msg.error ? p.reject(new Error(JSON.stringify(msg.error))) : p.resolve(msg.result);
    } else if (msg.method === 'Runtime.exceptionThrown') {
      logs.push(`[${msg.sessionId.slice(0, 4)}] EXCEPTION ${msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text}`);
    } else if (msg.method === 'Runtime.consoleAPICalled' && ['error', 'warning'].includes(msg.params.type)) {
      logs.push(`[${msg.sessionId.slice(0, 4)}] console.${msg.params.type}: ${msg.params.args.map(a => a.value ?? a.description).join(' ')}`);
    }
  }
});
const cdp = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
  const id = ++seq;
  pendingCalls.set(id, { resolve, reject });
  out.write(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }) + '\0');
});
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function evalIn(sessionId, expr) {
  const r = await cdp('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }, sessionId);
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
  return r.result.value;
}
async function attach(targetId) {
  const { sessionId } = await cdp('Target.attachToTarget', { targetId, flatten: true });
  await cdp('Runtime.enable', {}, sessionId);
  return sessionId;
}

let failures = 0;
const check = (name, ok, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${extra}`); if (!ok) failures++; };

try {
  const { id: extId } = await cdp('Extensions.loadUnpacked', { path: EXT });
  check('extension loads', !!extId, extId);
  await sleep(1500);

  let { targetInfos } = await cdp('Target.getTargets');
  const sw = targetInfos.find(t => t.type === 'service_worker' && t.url.includes(extId));
  check('service worker running', !!sw);
  const swS = await attach(sw.targetId);

  // Manager page (opened on install) acts as our command console.
  let mgr = null;
  for (let i = 0; i < 25 && !mgr; i++) {
    ({ targetInfos } = await cdp('Target.getTargets'));
    mgr = targetInfos.find(t => t.url.includes(extId) && t.url.endsWith('manager.html'));
    if (!mgr) await new Promise(r => setTimeout(r, 200));
  }
  check('manager opens on install', !!mgr);
  if (!mgr) mgr = { targetId: (await cdp('Target.createTarget', { url: `chrome-extension://${extId}/manager.html` })).targetId };
  await sleep(500);
  const mS = await attach(mgr.targetId);
  const ui = cmd => evalIn(mS, `chrome.runtime.sendMessage(${JSON.stringify(cmd)})`);
  await ui({ cmd: 'setSettings', settings: { showDialog: false, showProgress: false, showComplete: false, notify: false, connections: 6 } });

  await ui({ cmd: 'probe', url: base + '/files/archive.zip' });
  ({ targetInfos } = await cdp('Target.getTargets'));
  const off = targetInfos.find(t => t.url.endsWith('offscreen.html'));
  var oS; if (off) { oS = await attach(off.targetId); logs.push('attached offscreen ' + oS.slice(0,4)); }
  // Open the test page and click the link.
  const { targetId: pageId } = await cdp('Target.createTarget', { url: base + '/page.html' });
  await sleep(1500);
  const pS = await attach(pageId);
  await evalIn(pS, 'document.getElementById("l").click(), true');

  let rec = null;
  for (let i = 0; i < 60; i++) {
    await sleep(500);
    const list = await ui({ cmd: 'list' });
    rec = list.downloads.find(r => r.filename === 'archive.zip');
    if (rec && (rec.status === 'completed' || rec.status === 'error')) break;
  }
  ({ targetInfos } = await cdp('Target.getTargets'));
  console.log('targets:', targetInfos.map(t => t.type + ' ' + t.url).join(' | '));
  console.log('REC', JSON.stringify({ status: rec?.status, size: rec?.size, downloaded: rec?.downloaded, error: rec?.error, segments: rec?.segments }));
  console.log(reqlog.slice(0,60).join('\n'));
  check('download captured by SwiftGet', !!rec, rec ? `(status ${rec.status})` : '');
  check('download completed', rec && rec.status === 'completed', rec && rec.error ? rec.error : '');
  check('used several connections', rec && rec.segments && rec.segments.length > 1, rec ? `(${rec.segments.length} parts, ${ranges} range requests)` : '');
  const saved = path.join(dl, 'Compressed', 'archive.zip');
  check('saved to Downloads/Compressed', fs.existsSync(saved), saved);
  if (fs.existsSync(saved)) check('saved bytes identical', Buffer.compare(fs.readFileSync(saved), DATA) === 0);
  const native = fs.readdirSync(dl).filter(f => f.startsWith('archive'));
  check('Chrome\'s own copy was cancelled', native.length === 0, native.join(','));

  // Video grabber: the <video> on the page should have been detected.
  const media = await evalIn(mS, `chrome.tabs.query({}).then(ts => ts.find(t => t.url.endsWith('/page.html'))).then(t => chrome.runtime.sendMessage({cmd:'getMedia', tabId: t.id}))`);
  check('video detected by grabber', media.items && media.items.some(i => i.url.endsWith('/movie.mp4')), JSON.stringify(media.items?.map(i => i.label)));
  const btn = await evalIn(pS, `[...document.documentElement.children].some(e => e.shadowRoot === null && e.style.position === 'fixed')`);
  check('download button injected over video', btn);

  // Pause/resume through the service worker on a manual add.
  const added = await ui({ cmd: 'add', info: { url: base + '/files/archive.zip', filename: 'second.zip', nameLocked: true }, start: true });
  await sleep(200);
  await ui({ cmd: 'pause', id: added.id });
  await ui({ cmd: 'resume', id: added.id });
  let r2;
  for (let i = 0; i < 40; i++) {
    await sleep(500);
    r2 = (await ui({ cmd: 'get', id: added.id })).rec;
    if (r2.status === 'completed' || r2.status === 'error') break;
  }
  check('manual add + pause/resume completes', r2.status === 'completed', r2.error || r2.status);
  const s2 = path.join(dl, 'Compressed', 'second.zip');
  check('second file identical', fs.existsSync(s2) && Buffer.compare(fs.readFileSync(s2), DATA) === 0);

  // HLS (AES-128) through the full pipeline.
  const h = await ui({ cmd: 'add', info: { url: base + '/hls/master.m3u8', type: 'hls', filename: 'stream.ts', nameLocked: true }, start: true });
  let r3;
  for (let i = 0; i < 40; i++) {
    await sleep(500);
    r3 = (await ui({ cmd: 'get', id: h.id })).rec;
    if (r3.status === 'completed' || r3.status === 'error') break;
  }
  check('hls stream completes', r3.status === 'completed', r3.error || r3.status);
  const s3 = path.join(dl, 'Video', 'stream.ts');
  check('hls file decrypted + in order', fs.existsSync(s3) && Buffer.compare(fs.readFileSync(s3), Buffer.concat(segs)) === 0);

  // Every UI page should load without exceptions.
  for (const page of ['popup.html', 'options.html', 'dialog.html', `progress.html?id=${added.id}`, 'links.html']) {
    const { targetId } = await cdp('Target.createTarget', { url: `chrome-extension://${extId}/${page}` });
    const s = await attach(targetId);
    await sleep(800);
    const ok = await evalIn(s, 'document.readyState');
    check(`page ${page} loads`, ok === 'complete');
  }
  // Screenshots for a visual check.
  const slow = await ui({ cmd: 'add', info: { url: base + '/files/archive.zip', filename: 'big-installer.exe', nameLocked: true, size: DATA.length }, start: false });
  async function shot(url, file, w, h) {
    const { targetId } = await cdp('Target.createTarget', { url });
    const s = await attach(targetId);
    await cdp('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false }, s);
    await sleep(1200);
    const { data } = await cdp('Page.captureScreenshot', { format: 'png' }, s);
    fs.writeFileSync(path.join(WORK, file), Buffer.from(data, 'base64'));
  }
  await shot(`chrome-extension://${extId}/manager.html`, 'shot-manager.png', 1100, 520);
  await shot(`chrome-extension://${extId}/progress.html?id=${added.id}`, 'shot-done.png', 560, 480);
  await shot(`chrome-extension://${extId}/dialog.html`, 'shot-dialog.png', 600, 470);
  await sleep(500);
} catch (e) {
  console.log('ERROR', e.message);
  failures++;
} finally {
  if (logs.length) console.log('--- console errors/exceptions ---\n' + logs.join('\n'));
  chrome.kill();
  server.close();
  console.log(failures ? `${failures} FAILED` : 'ALL PASSED');
  process.exit(failures ? 1 : 0);
}
