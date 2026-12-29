// Detection: sniffed playlists, extension-less URLs, players in cross-site frames, detection log.
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { launch, sleep } from './harness.mjs';

const [EXT, WORK] = process.argv.slice(2);
const segs = Array.from({ length: 4 }, () => crypto.randomBytes(120000));
let refererFailures = 0;

// Player host (different origin: localhost vs 127.0.0.1) insists on the frame's Referer.
const player = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  const okRef = (req.headers.referer || '').startsWith(playerOrigin + '/embed');
  if (u.pathname === '/embed') {
    res.setHeader('Content-Type', 'text/html');
    return res.end(`<video width=640 height=360></video><script>
      fetch('/api/stream?id=7').then(r => r.text());
      fetch('/api/manifest?v=2').then(r => r.text());
      fetch('/api/config').then(r => r.json());
      fetch('/api/notes').then(r => r.text());
      fetch('/small.mp4');
    </script>`);
  }
  if (!okRef) { refererFailures++; console.log('   403 for', u.pathname, 'referer=', req.headers.referer); res.writeHead(403); return res.end('bad referer'); }
  if (u.pathname === '/api/stream') {
    res.setHeader('Content-Type', 'text/plain');
    return res.end('#EXTM3U\n#EXT-X-TARGETDURATION:4\n' + segs.map((_, i) => `#EXTINF:4,\n/chunk?n=${i}\n`).join('') + '#EXT-X-ENDLIST\n');
  }
  if (u.pathname === '/chunk') { res.setHeader('Content-Type', 'application/octet-stream'); return res.end(segs[+u.searchParams.get('n')]); }
  if (u.pathname === '/api/manifest') {
    res.setHeader('Content-Type', 'application/octet-stream');
    return res.end('<?xml version="1.0"?><MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT8S"><Period><AdaptationSet mimeType="video/mp4"><Representation id="v" bandwidth="500000" height="360" codecs="avc1"><SegmentTemplate media="v$Number$.m4s" initialization="vinit.mp4" duration="4" timescale="1"/></Representation></AdaptationSet></Period></MPD>');
  }
  if (u.pathname === '/api/config') { res.setHeader('Content-Type', 'application/json'); return res.end('{"a":1}'); }
  if (u.pathname === '/api/notes') { res.setHeader('Content-Type', 'text/plain'); return res.end('just some text'); }
  if (u.pathname === '/small.mp4') { res.setHeader('Content-Type', 'video/mp4'); return res.end(Buffer.alloc(50000)); }
  res.writeHead(404); res.end();
});
await new Promise(r => player.listen(0, 'localhost', r));
const playerOrigin = `http://localhost:${player.address().port}`;

const site = http.createServer((req, res) => {
  res.setHeader('Content-Type', 'text/html');
  res.end(`<title>My Test Show</title><h1>Episode</h1><iframe src="${playerOrigin}/embed" width=700 height=400></iframe>`);
});
await new Promise(r => site.listen(0, '127.0.0.1', r));
const siteUrl = `http://127.0.0.1:${site.address().port}/watch`;

let failures = 0;
const check = (n, ok, x = '') => { console.log(`${ok ? 'PASS' : 'FAIL'} ${n} ${x}`); if (!ok) failures++; };
const h = await launch(EXT, WORK);
try {
  const mgr = await h.open(`chrome-extension://${h.extId}/manager.html`);
  const ui = cmd => h.evalIn(mgr, `chrome.runtime.sendMessage(${JSON.stringify(cmd)})`);
  await ui({ cmd: 'setSettings', settings: { showDialog: false, showProgress: false, showComplete: false, notify: false } });
  await h.open(siteUrl);
  await sleep(3500);
  const tabId = await h.evalIn(mgr, `chrome.tabs.query({}).then(ts => ts.find(t => t.url.endsWith('/watch')).id)`);
  const { items } = await ui({ cmd: 'getMedia', tabId });
  const hls = items.find(i => i.kind === 'hls');
  const dash = items.find(i => i.kind === 'dash');
  check('extension-less HLS served as text/plain detected', !!hls, hls && hls.label);
  check('DASH served as octet-stream detected', !!dash, dash && dash.label);
  check('HLS probed with the frame\'s Referer (segment count known)', hls && /HLS · 0:16/.test(hls.label), hls && hls.label);
  check('referrer recorded as the player frame', hls && hls.referrer.startsWith(playerOrigin + '/embed'), hls && hls.referrer);
  check('no false positives (json/text/small file)', items.length === 2, items.map(i => i.url).join(' | '));

  const { log } = await ui({ cmd: 'getLog', tabId });
  const find = (part, re) => log.find(e => e.url.includes(part) && re.test(e.decision));
  console.log(log.map(e => `   ${e.decision}  <-  ${e.url.replace(/^https?:\/\/[^/]+/, '')}`).join('\n'));
  check('log: HLS added, recognised by content, from frame', !!find('/api/stream', /added.*recognised by content.*frame/));
  check('log: plain text checked and rejected', !!find('/api/notes', /not a playlist/));
  check('log: small mp4 explained', !!find('/small.mp4', /too small/));
  check('log: JSON API call not logged (noise)', !log.some(e => e.url.includes('/api/config')));

  // Popup detection log, rendered for the test tab.
  {
    const pop = await h.open(`chrome-extension://${h.extId}/popup.html`);
    await h.cdp('Emulation.setDeviceMetricsOverride', { width: 380, height: 560, deviceScaleFactor: 1, mobile: false }, pop);
    await h.cdp('Page.enable', {}, pop);
    await h.cdp('Page.addScriptToEvaluateOnNewDocument', { source: `chrome.tabs.query = async () => [{ id: ${tabId} }];` }, pop);
    await h.cdp('Page.reload', {}, pop);
    await sleep(1200);
    await h.evalIn(pop, `document.getElementById('show-log').click(), true`);
    await sleep(600);
    const rows = await h.evalIn(pop, `document.querySelectorAll('#log .row').length`);
    check('popup shows detection log rows', rows >= 4, rows + ' rows');
    const { data } = await h.cdp('Page.captureScreenshot', { format: 'png' }, pop);
    fs.writeFileSync(path.join(WORK, 'shot-log.png'), Buffer.from(data, 'base64'));
  }

  // Download it: every request must carry the frame Referer.
  const before = refererFailures;
  await ui({ cmd: 'downloadMedia', tabId, key: hls.key });
  await sleep(1500);
  const dlg = (await h.cdp('Target.getTargets')).targetInfos.find(t => t.url.includes('dialog.html'));
  check('grabber opens the download dialog', !!dlg);
  const ds = await h.attach(dlg.targetId);
  await sleep(1200);
  check('dialog suggests the page title as name', (await h.evalIn(ds, `document.getElementById('filename').value`)) === 'My Test Show.mp4');
  await h.evalIn(ds, `document.getElementById('start').click(), true`).catch(() => {});
  await sleep(1000);
  const list = (await ui({ cmd: 'list' })).downloads;
  const rec0 = list.find(r => r.type === 'hls');
  let rec = rec0;
  for (let i = 0; rec && i < 30 && !['completed', 'error'].includes(rec.status); i++) {
    await sleep(500);
    rec = (await ui({ cmd: 'get', id: rec0.id })).rec;
  }
  check('download via grabber completes', rec && rec.status === 'completed', rec ? rec.error || rec.status : 'no record');
  check('named after the page title', rec && rec.filename === 'My Test Show.ts', rec && rec.filename);
  const file = rec && path.join(h.dl, 'Video', rec.filename);
  check('bytes identical', file && fs.existsSync(file) && Buffer.compare(fs.readFileSync(file), Buffer.concat(segs)) === 0);
  check('server never saw a wrong Referer from SwiftGet', refererFailures === before, `${refererFailures - before} rejected`);
} catch (e) {
  console.log('ERROR', e.stack);
  failures++;
} finally {
  const noisy = h.logs.filter(l => /EXCEPTION|error/i.test(l) && !/403|404|Failed to load resource/.test(l));
  if (noisy.length) console.log('--- console ---\n' + noisy.join('\n'));
  h.kill(); player.close(); site.close();
  console.log(failures ? `${failures} FAILED` : 'ALL PASSED');
  process.exit(failures ? 1 : 0);
}
