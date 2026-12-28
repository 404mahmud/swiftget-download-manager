// Quick wins: hand-off to Chrome, POST forms left to Chrome, direct-mode checkpoints,
// subtitles (HLS + DASH, temp + direct), configurable detection limits.
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { launch, sleep } from './harness.mjs';

const [EXT, WORK] = process.argv.slice(2);
const FILE = crypto.randomBytes(700 * 1024);
const BIG = crypto.randomBytes(6 * 1024 * 1024 + 777);
const SEG = [0, 1, 2].map(() => crypto.randomBytes(90000));
const hits = { guarded: [], wall: [] };

const vtt = (lang, n, mpegts) => `WEBVTT\nX-TIMESTAMP-MAP=MPEGTS:${mpegts},LOCAL:00:00:00.000\n\n00:00:0${n}.000 --> 00:00:0${n + 1}.500\n${lang} line ${n}\n`;

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  const p = u.pathname;
  const html = b => { res.setHeader('Content-Type', 'text/html'); res.end(b); };
  const navigating = req.headers['sec-fetch-mode'] === 'navigate';
  if (p === '/links') return html(`<a id=g href="/guarded.zip">g</a> <a id=w href="/wall.zip">w</a>
    <form id=f method=post action="/posted.zip"><input name=x value=1></form>`);
  // Only a real browser navigation gets the file (stands in for a one-time token / bot check).
  if (p === '/guarded.zip') {
    hits.guarded.push(req.headers['sec-fetch-mode']);
    if (!navigating) { res.writeHead(403); return res.end('no'); }
    res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': FILE.length }); return res.end(FILE);
  }
  // Non-browser requests get a login page with status 200.
  if (p === '/wall.zip') {
    hits.wall.push(req.headers['sec-fetch-mode']);
    if (!navigating) return html('<form>Please log in</form>');
    res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': FILE.length }); return res.end(FILE);
  }
  if (p === '/posted.zip') {
    if (req.method !== 'POST') { res.writeHead(405); return res.end(); }
    res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Disposition': 'attachment; filename="posted.zip"', 'Content-Length': FILE.length });
    return res.end(FILE);
  }
  if (p === '/big.bin') {
    const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
    let s = 0, e = BIG.length - 1;
    const h = { 'Content-Type': 'application/octet-stream', 'Accept-Ranges': 'bytes' };
    if (m) { s = +m[1]; e = m[2] ? +m[2] : e; h['Content-Range'] = `bytes ${s}-${e}/${BIG.length}`; }
    h['Content-Length'] = e - s + 1;
    res.writeHead(m ? 206 : 200, h);
    const body = BIG.subarray(s, e + 1);
    for (let o = 0; o < body.length; o += 16 * 1024) {
      if (res.destroyed) return;
      res.write(body.subarray(o, o + 16 * 1024));
      await sleep(100);
    }
    return res.end();
  }
  // HLS (TS) with two subtitle renditions, segmented WebVTT.
  if (p === '/hls/master.m3u8') return res.end('#EXTM3U\n' +
    '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="s",NAME="English",LANGUAGE="en",AUTOSELECT=YES,URI="sub-en.m3u8"\n' +
    '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="s",NAME="Français",LANGUAGE="fr",DEFAULT=YES,URI="sub-fr.m3u8"\n' +
    '#EXT-X-STREAM-INF:BANDWIDTH=800000,CODECS="avc1.42e01e",SUBTITLES="s"\nvideo.m3u8\n');
  if (p === '/hls/video.m3u8') return res.end('#EXTM3U\n#EXT-X-TARGETDURATION:4\n' + SEG.map((_, i) => `#EXTINF:4,\nv${i}.ts\n`).join('') + '#EXT-X-ENDLIST\n');
  let m;
  if ((m = /^\/hls\/v(\d)\.ts$/.exec(p))) return res.end(SEG[+m[1]]);
  if ((m = /^\/hls\/sub-(\w+)\.m3u8$/.exec(p))) return res.end(`#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\n${m[1]}-0.vtt\n#EXTINF:4,\n${m[1]}-1.vtt\n#EXT-X-ENDLIST\n`);
  if ((m = /^\/hls\/(\w+)-(\d)\.vtt$/.exec(p))) { res.setHeader('Content-Type', 'text/vtt'); return res.end(vtt(m[1], 1, 900000 + +m[2] * 360000)); }
  // DASH: one plain video track + a single-file WebVTT track.
  if (p === '/dash/m.mpd') {
    res.setHeader('Content-Type', 'application/dash+xml');
    return res.end(`<?xml version="1.0"?><MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT12S"><Period>
      <AdaptationSet mimeType="video/mp4"><Representation id="v" bandwidth="500000" height="360" codecs="avc1"><SegmentList duration="4" timescale="1">${SEG.map((_, i) => `<SegmentURL media="/hls/v${i}.ts"/>`).join('')}</SegmentList></Representation></AdaptationSet>
      <AdaptationSet mimeType="text/vtt" lang="de"><Role schemeIdUri="urn:mpeg:dash:role:2011" value="subtitle"/><Label>Deutsch</Label><Representation id="sub-de" bandwidth="100"><BaseURL>/dash/de.vtt</BaseURL></Representation></AdaptationSet>
    </Period></MPD>`);
  }
  if (p === '/dash/de.vtt') return res.end('WEBVTT\n\n00:00:02.000 --> 00:00:04.000\nGuten Tag\n');
  if (p === '/sniffy') return html(`<script>for (let i = 0; i < 5; i++) fetch('/api/t' + i).then(r => r.text());</script>`);
  if (/^\/api\/t\d$/.test(p)) { res.setHeader('Content-Type', 'text/plain'); return res.end('hello'); }
  res.writeHead(404); res.end();
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

let failures = 0;
const check = (n, ok, x = '') => { console.log(`${ok ? 'PASS' : 'FAIL'} ${n} ${x}`); if (!ok) failures++; };
const h = await launch(EXT, WORK);
try {
  const mgr = await h.open(`chrome-extension://${h.extId}/manager.html`);
  const ui = cmd => h.evalIn(mgr, `chrome.runtime.sendMessage(${JSON.stringify(cmd)})`);
  await ui({ cmd: 'setSettings', settings: { showDialog: false, showProgress: false, showComplete: false, notify: false, minSizeKB: 1 } });
  const list = async () => (await ui({ cmd: 'list' })).downloads;
  async function waitFor(pred, ms = 20000) {
    for (let t = 0; t < ms; t += 400) { const r = (await list()).find(pred); if (r && ['completed', 'error'].includes(r.status)) return r; await sleep(400); }
    return (await list()).find(pred);
  }
  const same = (file, buf) => fs.existsSync(file) && Buffer.compare(fs.readFileSync(file), buf) === 0;

  // ---------- 1. hand-off to Chrome
  const page = await h.open(`${base}/links`);
  await h.evalIn(page, `document.getElementById('g').click(), true`);
  let r = await waitFor(x => x.url.endsWith('/guarded.zip'));
  check('403 to SwiftGet -> Chrome finishes it', r && r.status === 'completed' && r.handoff, r && (r.error || r.status));
  check('handed-off file saved in category folder, intact', same(path.join(h.dl, 'Compressed', 'guarded.zip'), FILE));
  check('server saw SwiftGet once, then Chrome', hits.guarded.join(',').endsWith('cors,navigate'), hits.guarded.join(','));

  const page2 = await h.open(`${base}/links`);
  await h.evalIn(page2, `document.getElementById('w').click(), true`);
  r = await waitFor(x => x.url.endsWith('/wall.zip'));
  check('login page instead of file -> handed to Chrome', r && r.status === 'completed' && r.handoff && /web page/.test(r.handoffReason || ''), r && (r.error || r.handoffReason));
  check('...and not saved as a broken zip', same(path.join(h.dl, 'Compressed', 'wall.zip'), FILE));

  // Non-captured (manually added) download that gets 403: fails normally, no hand-off.
  const { id: manualId } = await ui({ cmd: 'add', info: { url: base + '/guarded.zip', filename: 'manual.zip', nameLocked: true }, start: true });
  r = await waitFor(x => x.id === manualId);
  check('manual add with 403 reports error (no surprise hand-off)', r.status === 'error' && !r.handoff, r.error);

  // ---------- 2. POST form downloads stay with Chrome
  const before = (await list()).length;
  const page3 = await h.open(`${base}/links`);
  await h.evalIn(page3, `document.getElementById('f').submit(), true`);
  await sleep(2500);
  check('POST form download not captured', (await list()).length === before);
  check('...Chrome saved it itself', same(path.join(h.dl, 'posted.zip'), FILE));

  // ---------- 3. subtitles, temp mode
  const { id: h1 } = await ui({ cmd: 'add', info: { url: base + '/hls/master.m3u8', type: 'hls', filename: 'show.ts', nameLocked: true }, start: true });
  r = await waitFor(x => x.id === h1);
  await sleep(800);
  r = (await ui({ cmd: 'get', id: h1 })).rec;
  check('HLS completes', r.status === 'completed', r.error || '');
  const lang = await h.evalIn(mgr, 'navigator.language');
  const enFile = path.join(h.dl, 'Video', 'show.en.vtt');
  check(`auto subtitle = browser language (${lang})`, fs.existsSync(enFile) && !fs.existsSync(path.join(h.dl, 'Video', 'show.fr.vtt')), (r.subtitles || []).join(','));
  const en = fs.existsSync(enFile) ? fs.readFileSync(enFile, 'utf8') : '';
  check('segments joined with timestamp maps applied', /00:00:01.000 --> 00:00:02.500\nen line 1/.test(en) && /00:00:05.000 --> 00:00:06.500\nen line 1/.test(en), JSON.stringify(en));

  const { id: h2 } = await ui({ cmd: 'add', info: { url: base + '/hls/master.m3u8', type: 'hls', filename: 'all.ts', nameLocked: true, subChoice: 'all' }, start: true });
  await waitFor(x => x.id === h2); await sleep(800);
  check('"All subtitles" saves every track', ['en', 'fr'].every(l => fs.existsSync(path.join(h.dl, 'Video', `all.${l}.vtt`))));
  const { id: h3 } = await ui({ cmd: 'add', info: { url: base + '/hls/master.m3u8', type: 'hls', filename: 'nosubs.ts', nameLocked: true, subChoice: 'none' }, start: true });
  await waitFor(x => x.id === h3); await sleep(800);
  check('"No subtitles" saves none', !fs.readdirSync(path.join(h.dl, 'Video')).some(f => f.startsWith('nosubs.') && f.endsWith('.vtt')));

  const { id: d1 } = await ui({ cmd: 'add', info: { url: base + '/dash/m.mpd', type: 'dash', filename: 'film.mp4', nameLocked: true, subChoice: 'sub-de' }, start: true });
  r = await waitFor(x => x.id === d1); await sleep(800);
  const de = path.join(h.dl, 'Video', 'film.de.vtt');
  check('DASH WebVTT track saved', r.status === 'completed' && fs.existsSync(de) && fs.readFileSync(de, 'utf8').includes('Guten Tag'), r.error || '');
  check('DASH video bytes intact', same(path.join(h.dl, 'Video', 'film.mp4'), Buffer.concat(SEG)));

  // Dialog shows the subtitle choice.
  await ui({ cmd: 'openDialog', info: { url: base + '/hls/master.m3u8', type: 'hls' } });
  await sleep(2000);
  const dlg = (await h.cdp('Target.getTargets')).targetInfos.find(t => t.url.includes('dialog.html'));
  if (dlg) {
    const ds = await h.attach(dlg.targetId);
    await h.cdp('Emulation.setDeviceMetricsOverride', { width: 600, height: 540, deviceScaleFactor: 1, mobile: false }, ds);
    await sleep(600);
    const st = await h.evalIn(ds, `({ shown: !document.getElementById('subs-row').hidden, value: document.getElementById('subs').value, opts: [...document.getElementById('subs').options].map(o => o.text) })`);
    check('dialog offers subtitles, preselects browser language', st.shown && st.value.endsWith('sub-en.m3u8') && st.opts.length === 4, JSON.stringify(st));
    const { data } = await h.cdp('Page.captureScreenshot', { format: 'png' }, ds);
    fs.writeFileSync(path.join(WORK, 'shot-dialog-subs.png'), Buffer.from(data, 'base64'));
    await h.evalIn(ds, 'window.close(), true').catch(() => {});
  } else check('dialog opened', false);

  // ---------- 4. detection limit setting
  await ui({ cmd: 'setSettings', settings: { sniffPerPage: 2 } });
  await h.open(`${base}/sniffy`);
  await sleep(2500);
  const tabId = await h.evalIn(mgr, `chrome.tabs.query({}).then(ts => ts.find(t => t.url.endsWith('/sniffy')).id)`);
  const { log } = await ui({ cmd: 'getLog', tabId });
  check('content checks capped by the setting', log.filter(e => /not a playlist/.test(e.decision)).length === 2 && log.filter(e => /limit reached/.test(e.decision)).length === 3, log.map(e => e.decision).join(' | '));

  // ---------- 5. direct mode: periodic checkpoints + subtitles
  await h.evalIn(mgr, `(async () => {
    const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('picked', { create: true });
    const m = await import('/lib/idb.js'); await m.setHandle('root', dir); return true; })()`);
  await ui({ cmd: 'setSettings', settings: { directSave: true, directFolder: 'picked', checkpointMs: 1200 } });
  const { id: b1 } = await ui({ cmd: 'add', info: { url: base + '/big.bin', filename: 'big.zip', nameLocked: true }, start: true });
  let ck = null;
  for (let i = 0; i < 30 && !ck; i++) {
    await sleep(500);
    const rec = (await ui({ cmd: 'get', id: b1 })).rec;
    if (rec.status === 'downloading' && rec.checkpoint && rec.checkpoint.downloaded > 0) ck = rec.checkpoint;
  }
  check('checkpoint recorded while still downloading', !!ck, ck ? `${ck.downloaded} bytes` : '');
  if (ck) {
    // Every byte the checkpoint claims must already be in the real file on disk.
    const ok = await h.evalIn(mgr, `(async () => {
      const d = await (await (await navigator.storage.getDirectory()).getDirectoryHandle('picked')).getDirectoryHandle('Compressed');
      const f = new Uint8Array(await (await (await d.getFileHandle('big.zip')).getFile()).arrayBuffer());
      return { size: f.length, parts: ${JSON.stringify(ck.segments)}.map(s => ({ start: s.start, n: s.pos, bytes: Array.from(f.subarray(s.start, s.start + s.pos).subarray(0, 4096)) , tail: s.pos ? Array.from(f.subarray(s.start + s.pos - 64, s.start + s.pos)) : [] })) };
    })()`);
    const good = ok.parts.length > 0 && ok.parts.every(pt => Buffer.from(pt.bytes).equals(BIG.subarray(pt.start, pt.start + Math.min(pt.n, 4096))) &&
      Buffer.from(pt.tail).equals(BIG.subarray(pt.start + pt.n - (pt.n ? 64 : 0), pt.start + pt.n)));
    check('checkpointed data is really on disk (committed)', good, `${ok.parts.length} parts, file ${ok.size} bytes`);
  }
  r = await waitFor(x => x.id === b1, 40000);
  const sha = await h.evalIn(mgr, `(async () => {
    const d = await (await (await navigator.storage.getDirectory()).getDirectoryHandle('picked')).getDirectoryHandle('Compressed');
    const b = await (await (await d.getFileHandle('big.zip')).getFile()).arrayBuffer();
    return [...new Uint8Array(await crypto.subtle.digest('SHA-256', b))].map(x => x.toString(16).padStart(2, '0')).join('');
  })()`);
  check('direct download with checkpoints is byte-identical', r.status === 'completed' && sha === crypto.createHash('sha256').update(BIG).digest('hex'), r.error || '');

  const { id: d2 } = await ui({ cmd: 'add', info: { url: base + '/dash/m.mpd', type: 'dash', filename: 'film.mp4', nameLocked: true, subChoice: 'sub-de' }, start: true });
  r = await waitFor(x => x.id === d2); await sleep(800);
  r = (await ui({ cmd: 'get', id: d2 })).rec;
  const sub = await h.evalIn(mgr, `(async () => {
    const d = await (await (await navigator.storage.getDirectory()).getDirectoryHandle('picked')).getDirectoryHandle('Video');
    return (await (await d.getFileHandle('film.de.vtt')).getFile()).text();
  })()`).catch(e => 'ERR ' + e.message);
  check('direct mode: subtitles written into the folder', /Guten Tag/.test(sub) && (r.subtitles || [])[0] === 'picked/Video/film.de.vtt', (r.subtitles || []).join(','));
  const dls = await h.evalIn(mgr, `chrome.downloads.search({}).then(l => l.map(d => [d.url.slice(0, 60), d.filename, d.state, d.error || '', d.byExtensionId || ''].join(' | ')))`);
  console.log('--- chrome downloads ---\n' + dls.join('\n'));
  const walk = d => fs.readdirSync(d, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(path.join(d, e.name)) : [path.relative(h.dl, path.join(d, e.name))]);
  console.log('--- files ---\n' + walk(h.dl).join('\n'));
  console.log('--- records ---\n' + (await list()).map(x => [x.filename, x.status, x.error, x.handoff, x.handoffReason].join(' | ')).join('\n'));
} catch (e) {
  console.log('ERROR', e.stack);
  failures++;
} finally {
  const noisy = h.logs.filter(l => /EXCEPTION|Uncaught|TypeError|ReferenceError/i.test(l));
  if (noisy.length) console.log('--- console ---\n' + noisy.join('\n'));
  h.kill(); server.close();
  console.log(failures ? `${failures} FAILED` : 'ALL PASSED');
  process.exit(failures ? 1 : 0);
}
