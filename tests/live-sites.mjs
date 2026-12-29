// Manual check against real servers: open-source downloads and public test streams only.
// Needs internet; not part of the normal run.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { launch, sleep } from './harness.mjs';
const [EXT, WORK, ONLY] = process.argv.slice(2); // ONLY: a pattern; run just the steps whose name matches
const mp4 = await import(pathToFileURL(EXT + '/lib/mp4.js').href);
let failures = 0;
const check = (n, ok, x = '') => { console.log(`${ok ? 'PASS' : 'FAIL'} ${n} ${x}`); if (!ok) failures++; };
const sha = f => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const outputs = {};
const srv = http.createServer((req, res) => {
  const f = outputs[decodeURIComponent(new URL(req.url, 'http://x').pathname.slice(1))];
  if (!f) { res.setHeader('Content-Type', 'text/html'); return res.end('<video id=v muted></video>'); }
  const b = fs.readFileSync(f), m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
  const s = m ? +m[1] : 0, e = m && m[2] ? +m[2] : b.length - 1;
  res.writeHead(m ? 206 : 200, { 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes', 'Content-Length': e - s + 1, ...(m ? { 'Content-Range': `bytes ${s}-${e}/${b.length}` } : {}) });
  res.end(b.subarray(s, e + 1));
});
await new Promise(r => srv.listen(0, '127.0.0.1', r));
const local = `http://127.0.0.1:${srv.address().port}`;
const h = await launch(EXT, WORK);
try {
  const mgr = await h.open(`chrome-extension://${h.extId}/manager.html`);
  const ui = cmd => h.evalIn(mgr, `chrome.runtime.sendMessage(${JSON.stringify(cmd)})`);
  await ui({ cmd: 'setSettings', settings: { showDialog: false, showProgress: false, showComplete: false, notify: false, minSizeKB: 1 } });
  const wait = async (id, s = 90) => { let r; for (let i = 0; i < s * 2; i++) { r = (await ui({ cmd: 'get', id })).rec; if (['completed', 'error'].includes(r.status)) break; await sleep(500); } return r; };
  const add = async info => (await ui({ cmd: 'add', info, start: true })).id;
  const step = async (name, fn) => { if (ONLY && !new RegExp(ONLY).test(name)) return; try { await fn(); } catch (e) { check(name, false, e.message.split('\n')[0]); } };
  const play = await h.open(`${local}/`);
  const playback = async file => {
    outputs.f = file;
    await h.cdp('Page.bringToFront', {}, play); // background tabs delay loading media
    return h.evalIn(play, `(async () => { const v = document.getElementById('v'); v.src = '/f?' + Math.random();
      await new Promise(r => { v.onloadedmetadata = r; v.onerror = r; setTimeout(r, 8000); });
      if (v.error) return { error: v.error.message }; v.play().catch(() => {}); await new Promise(r => setTimeout(r, 2500));
      const mid = { w: v.videoWidth, dur: v.duration, t: v.currentTime, audio: v.webkitAudioDecodedByteCount };
      v.currentTime = v.duration / 2; await new Promise(r => { v.onseeked = r; setTimeout(r, 4000); }); return { ...mid, seek: v.currentTime }; })()`);
  };

  await step('Alpine', async () => {
    const dir = 'https://dl-cdn.alpinelinux.org/alpine/v3.20/releases/x86_64/';
    const name = 'alpine-minirootfs-3.20.0-x86_64.tar.gz';
    const want = (await (await fetch(dir + name + '.sha256')).text()).split(/\s/)[0];
    const pg = await h.open(dir);
    await sleep(2000);
    await h.evalIn(pg, `[...document.links].find(a => a.href.endsWith('${name}')).click(), true`);
    let rec; for (let i = 0; i < 20 && !rec; i++) { await sleep(500); rec = (await ui({ cmd: 'list' })).downloads.find(r => r.url.endsWith(name)); }
    if (!rec) return check('Alpine mirror: link click captured', false);
    const r = await wait(rec.id);
    check('Alpine mirror: link click captured, matches published SHA-256', r.status === 'completed' && !r.handoff && sha(r.localPath) === want, r.error || `${r.size} bytes, resumable ${r.resumable}`);
  });
  await step('GitHub release', async () => {
    const r = await wait(await add({ url: 'https://github.com/ninja-build/ninja/releases/download/v1.12.1/ninja-linux.zip' }));
    const b = r.localPath && fs.readFileSync(r.localPath);
    check('GitHub release: signed redirect', r.status === 'completed' && r.filename === 'ninja-linux.zip' && b.length === r.size && b.readUInt32LE(0) === 0x04034b50, r.error || `${r.filename}, ${r.size} bytes`);
  });
  await step('Python', async () => {
    const id = await add({ url: 'https://www.python.org/ftp/python/3.12.0/Python-3.12.0.tgz' });
    let r; for (let i = 0; i < 100; i++) { r = (await ui({ cmd: 'get', id })).rec; if (r.downloaded > 1e6) break; await sleep(50); }
    await ui({ cmd: 'pause', id }); const at = (await ui({ cmd: 'get', id })).rec; await ui({ cmd: 'resume', id });
    r = await wait(id);
    const md5 = r.localPath && crypto.createHash('md5').update(fs.readFileSync(r.localPath)).digest('hex');
    const direct = crypto.createHash('md5').update(Buffer.from(await (await fetch(r.url)).arrayBuffer())).digest('hex');
    check('python.org: pause/resume, same bytes as a plain fetch', r.status === 'completed' && md5 === direct, r.error || `paused at ${at.downloaded} (${at.status}), ${r.size} bytes, md5 ${md5}`);
  });
  await step('missing', async () => {
    const r = await wait(await add({ url: 'https://www.python.org/ftp/python/3.12.0/nope.tgz' }));
    check('real 404 reported', r.status === 'error' && /404/.test(r.error), r.error);
  });
  const stream = (label, url, type, pick) => step(label, async () => {
    const p = await ui({ cmd: 'probe', url, type });
    if (!p || p.error) return check(`${label}: probe`, false, p && p.error);
    console.log('   ', label, (p.variants || p.videos || []).length, 'qualities,', (p.audio || p.audios || []).length, 'audio,', (p.subtitles || []).length, 'subtitles');
    const r = await wait(await add({ url, type, filename: label.replace(/\W+/g, '-') + '.mp4', nameLocked: true, ...pick(p) }), 150);
    if (r.status !== 'completed') return check(`${label}: downloads`, false, r.error || `${r.status} ${r.hls.done}/${r.hls.total}`);
    check(`${label}: downloads`, true, `${r.filename}, ${r.size} bytes, joined ${r.hls.joined}, subs ${(r.subtitles || []).length}`);
    if (/\.(mp4|webm)$/.test(r.filename)) {
      const pb = await playback(r.localPath);
      check(`${label}: plays with sound, seeks`, pb.w > 0 && pb.t > 1 && pb.audio > 0 && pb.seek > pb.dur / 3, JSON.stringify(pb));
    } else {
      const b = fs.readFileSync(r.localPath); let bad = 0; for (let i = 0; i < b.length; i += 188) if (b[i] !== 0x47) bad++;
      check(`${label}: valid TS packets`, b.length % 188 === 0 && !bad, `${bad} bad`);
    }
    await sleep(1000);
    const subs = ((await ui({ cmd: 'get', id: r.id })).rec.subtitles || []);
    if (subs.length) { const t = fs.readFileSync(path.join(h.dl, subs[0]), 'utf8'); check(`${label}: subtitles have cues`, (t.match(/-->/g) || []).length > 3, `${subs.length} file(s), first cue ${/.*-->.*/.exec(t)}`); }
  });
  const lowest = p => [...p.variants].reverse().find(v => /mp4a/.test(v.codecs)) || p.variants[p.variants.length - 1];
  const apple = 'https://devstreaming-cdn.apple.com/videos/streaming/examples/';
  await stream('Apple HLS fMP4', apple + 'img_bipbop_adv_example_fmp4/master.m3u8', 'hls', p => ({ variantUrl: lowest(p).url, subChoice: p.subtitles[0] && p.subtitles[0].id }));
  await stream('Apple HLS TS', apple + 'img_bipbop_adv_example_ts/master.m3u8', 'hls', p => ({ variantUrl: lowest(p).url }));
  await stream('Mux HLS', 'https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8', 'hls', p => ({ variantUrl: lowest(p).url }));
  const shaka = 'https://storage.googleapis.com/shaka-demo-assets/';
  const low = p => { const v = p.videos.filter(x => /mp4/.test(x.mimeType)); return { videoRep: v[v.length - 1].id }; };
  await stream('Shaka DASH', shaka + 'angel-one/dash.mpd', 'dash', p => ({ ...low(p), subChoice: 'all' }));
  await stream('Shaka WebM', shaka + 'angel-one/dash.mpd', 'dash', p => { const v = p.videos.filter(x => /webm/.test(x.mimeType)); return { videoRep: v[v.length - 1].id }; });
  await stream('Akamai DASH', 'https://dash.akamaized.net/akamai/bbb_30fps/bbb_30fps.mpd', 'dash', low);
  // Real live streams, recorded for 15 s.
  const liveStream = (label, url, type, pick) => step(label, async () => {
    const p = await ui({ cmd: 'probe', url, type });
    if (!p || p.error) return check(`${label}: probe`, false, p && p.error);
    const id = await add({ url, type, filename: label.replace(/\W+/g, '-') + '.mp4', nameLocked: true, live: true, ...pick(p) });
    await sleep(15000);
    await ui({ cmd: 'finish', id });
    const r = await wait(id, 20);
    check(`${label}: recorded and saved`, r.status === 'completed' && r.hls.seconds > 12 && r.hls.missed === 0, r.error || `${r.filename}, ${r.hls.seconds} s, missed ${r.hls.missed}`);
    if (r.status !== 'completed' || !r.filename.endsWith('.mp4')) return;
    const pb = await playback(r.localPath);
    check(`${label}: plays with sound, right length, seeks`, pb.w > 0 && pb.t > 1 && pb.audio > 0 && Math.abs(pb.dur - r.hls.seconds) < 1 && pb.seek > pb.dur / 3, JSON.stringify(pb));
  });
  await liveStream('Live DASH', 'https://livesim2.dashif.org/livesim2/periods_60/segtimeline_1/testpic_2s/Manifest.mpd', 'dash', () => ({}));
  await liveStream('Live DASH numbered', 'https://livesim2.dashif.org/livesim2/testpic_2s/Manifest.mpd', 'dash', () => ({}));
  await liveStream('Live HLS', 'https://demo.unified-streaming.com/k8s/live/stable/live.isml/.m3u8', 'hls', p => ({ variantUrl: p.variants.filter(v => v.resolution).at(-1).url }));
  await step('DRM', async () => {
    const r = await wait(await add({ url: shaka + 'angel-one-widevine/dash.mpd', type: 'dash', filename: 'drm.mp4', nameLocked: true }));
    check('real DRM stream refused', r.status === 'error' && /DRM/.test(r.error), r.error);
  });
  await step('hls.js demo', async () => {
    const pg = await h.open('https://hlsjs.video-dev.org/demo/');
    await sleep(4000);
    // The demo does not start by itself in headless Chrome, so use its own player library.
    await h.evalIn(pg, `(() => { const v = document.querySelector('video'); v.muted = true; const p = new Hls();
      p.loadSource('https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8'); p.attachMedia(v); v.play().catch(() => {}); return true; })()`);
    await sleep(9000);
    check('real page: video is playing', await h.evalIn(pg, `document.querySelector('video').currentTime > 1`));
    const tabId = await h.evalIn(mgr, `chrome.tabs.query({}).then(t => t.find(x => x.url.includes('hlsjs')).id)`);
    const { items } = await ui({ cmd: 'getMedia', tabId });
    if (!items.length) console.log((await ui({ cmd: 'getLog', tabId })).log.map(e => `      ${e.decision} <- ${e.url}`).join('\n'));
    check('grabber on a real player page', items.length === 1 && items[0].kind === 'hls', items.map(i => `${i.label} ${i.url}`).join(' | '));
  });
} catch (e) { console.log('ERROR', e.stack); failures++; } finally {
  console.log([...new Set(h.logs)].slice(0, 20).join('\n'));
  h.kill(); srv.close();
  console.log(failures ? `${failures} FAILED` : 'ALL PASSED');
  process.exit(failures ? 1 : 0);
}
