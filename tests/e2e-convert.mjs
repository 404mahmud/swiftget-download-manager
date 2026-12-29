// Streams saved as MP4 or WebM, played back in Chrome.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { launch, sleep } from './harness.mjs';
import { makeSegments, samplesOf, TsMuxer } from './ts-mux.mjs';
import { elements, readInit, readBlocks } from '../lib/webm.js';

const [EXT, WORK, MEDIA] = process.argv.slice(2);
const vf = path.join(MEDIA, 'video.mp4'), af = path.join(MEDIA, 'audio.mp4');
const src = makeSegments(vf, af, { count: 8 }), V = makeSegments(vf, af, { count: 8, muxer: new TsMuxer({ audio: false }) }), A = makeSegments(vf, af, { count: 8, muxer: new TsMuxer({ video: false }) });
const dolby = makeSegments(vf, af, { muxer: new TsMuxer({ audioType: 0x81 }) });
const webm = name => {
  const u8 = new Uint8Array(fs.readFileSync(path.join(MEDIA, name))), seg = elements(u8).find(e => e.id === 0x18538067);
  const c = elements(u8, seg.from, u8.length).filter(e => e.id === 0x1f43b675);
  const info = readInit(u8.slice(0, c[0].start));
  const time = x => readBlocks(u8.slice(x.start, x.to), info.tracks[0].number, info.scale)[0].time;
  return { init: Buffer.from(u8.slice(0, c[0].start)), segs: c.map(x => Buffer.from(u8.slice(x.start, x.to))), times: c.map(time) };
};
const WV = webm('video.webm'), WA = webm('audio.webm');
let slow = 0, liveStart = Date.now();
const list = (dir, n, extra = '#EXT-X-ENDLIST') => `#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:1\n#EXT-X-MEDIA-SEQUENCE:0\n${[...Array(n).keys()].map(i => `#EXTINF:0.45,\n${dir}${i}.ts\n`).join('')}${extra}\n`;
const line = x => x.times.map((t, i) => `<S t="${Math.round(t / 1e6)}" d="${Math.round(((x.times[i + 1] ?? t / 1 + 5e8) - t) / 1e6)}"/>`).join('');
const files = {
  '/one.m3u8': () => list('s/', 8), '/dolby.m3u8': () => list('d/', 4),
  '/two.m3u8': () => '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="English",DEFAULT=YES,URI="ta.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=500000,CODECS="avc1.42e01e,mp4a.40.2",AUDIO="a"\ntv.m3u8\n',
  '/tv.m3u8': () => list('v/', 8), '/ta.m3u8': () => list('a/', 8),
  '/live.m3u8': () => { const n = Math.min(8, 3 + Math.floor((Date.now() - liveStart) / 700)); return list('s/', n, n === 8 ? '#EXT-X-ENDLIST' : ''); },
  '/w.mpd': () => `<?xml version="1.0"?><MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT4.2S"><Period>
    ${[['video', WV, 'vp9'], ['audio', WA, 'opus']].map(([k, x, c]) => `<AdaptationSet contentType="${k}" mimeType="${k}/webm"><Representation id="${k}" bandwidth="300000" codecs="${c}"${k === 'video' ? ' width="320" height="180"' : ''}><SegmentTemplate timescale="1000" initialization="w/${k}/init" media="w/${k}/$Number$" startNumber="0"><SegmentTimeline>${line(x)}</SegmentTimeline></SegmentTemplate></Representation></AdaptationSet>`).join('')}</Period></MPD>`
};
const server = http.createServer(async (req, res) => {
  const p = new URL(req.url, 'http://x').pathname;
  if (files[p]) { res.setHeader('Content-Type', p.endsWith('mpd') ? 'application/dash+xml' : 'application/vnd.apple.mpegurl'); return res.end(files[p]()); }
  const m = /^\/([svad])\/(\d+)\.ts$/.exec(p), w = /^\/w\/(video|audio)\/(\w+)$/.exec(p);
  const body = m ? { s: src, v: V, a: A, d: dolby }[m[1]].ts[+m[2]] : w ? (x => (w[2] === 'init' ? x.init : x.segs[+w[2]]))(w[1] === 'video' ? WV : WA) : null;
  if (p.startsWith('/play/')) { // saved files, for the player
    const f = path.join(h.dl, decodeURIComponent(p.slice(6))), b = fs.readFileSync(f), r = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
    const s = r ? +r[1] : 0, e = r && r[2] ? +r[2] : b.length - 1;
    res.writeHead(r ? 206 : 200, { 'Content-Type': f.endsWith('webm') ? 'video/webm' : 'video/mp4', 'Accept-Ranges': 'bytes', 'Content-Length': e - s + 1, ...(r ? { 'Content-Range': `bytes ${s}-${e}/${b.length}` } : {}) });
    return res.end(b.subarray(s, e + 1));
  }
  if (p === '/blank') { res.setHeader('Content-Type', 'text/html'); return res.end('<title>x</title>'); }
  if (!body) { res.writeHead(404); return res.end(); }
  if (slow) await sleep(slow);
  res.setHeader('Content-Type', w ? 'video/webm' : 'video/mp2t'); res.end(body);
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const B = `http://127.0.0.1:${server.address().port}`;

let failures = 0;
const check = (n, ok, x = '') => { console.log(`${ok ? 'PASS' : 'FAIL'} ${n} ${x}`); if (!ok) failures++; };
const h = await launch(EXT, WORK);
try {
  const m = await h.open(`chrome-extension://${h.extId}/manager.html`), web = await h.open(`${B}/blank`);
  const ui = msg => h.evalIn(m, `chrome.runtime.sendMessage(${JSON.stringify(msg)})`);
  const wait = async (id, ok = r => ['completed', 'error'].includes(r.status)) => { let r; for (let i = 0; i < 100; i++) { r = (await ui({ cmd: 'get', id })).rec; if (r && ok(r)) break; await sleep(200); } return r; };
  const get = async info => wait((await ui({ cmd: 'add', info })).id);
  const where = r => [...r.savePath.split('/').slice(0, -1), r.filename].join('/');
  const read = r => new Uint8Array(fs.readFileSync(path.join(h.dl, where(r))));
  // Plays the file, jumps to its middle, and reports what the player saw.
  const play = r => h.evalIn(web, `new Promise(async done => {
    const v = document.createElement('video'); v.muted = true; v.src = ${JSON.stringify('/play/' + encodeURIComponent(where(r)))}; document.body.append(v);
    const on = (e, ms = 8000) => new Promise((ok, no) => { v.addEventListener(e, ok, { once: true }); v.addEventListener('error', () => no(new Error(v.error.message)), { once: true }); setTimeout(() => no(new Error('no ' + e)), ms); });
    try { await on('loadeddata'); const out = { duration: v.duration, w: v.videoWidth }; const s = on('seeked'); v.currentTime = 2; await s; out.at = v.currentTime; await v.play(); await new Promise(r => setTimeout(r, 900)); out.moved = v.currentTime - 2;
      out.audio = v.webkitAudioDecodedByteCount; out.frames = v.getVideoPlaybackQuality().totalVideoFrames; v.remove(); done(out); } catch (e) { v.remove(); done({ error: e.message }); } })`);
  const good = (p, len) => !p.error && Math.abs(p.duration - len) < 0.35 && p.w === 320 && p.moved > 0.3 && p.audio > 0 && p.frames > 0;
  const tracks = r => { const s = samplesOf(read(r)).samples; return [1, 2].map(t => s.filter(x => x.id === t)); };
  const want = k => src.segs.flatMap(s => s[k]);
  const same = (a, b) => a.length === b.length && a.every((x, i) => x.data.equals(b[i].data));
  const whole = r => { const [v, a] = tracks(r); return same(v, want('v')) && same(a, want('a')); };
  await ui({ cmd: 'setSettings', settings: { showDialog: false, showProgress: false, showComplete: false, notifications: false } });

  let r = await get({ url: `${B}/one.m3u8`, type: 'hls', filename: 'one.ts' });
  check('.ts stream saved as .mp4', r.status === 'completed' && r.filename === 'one.mp4', `${r.filename} ${r.error || ''}`);
  check('every picture and sound frame in it', whole(r));
  let p = await play(r);
  check('plays, right length, seeking works', good(p, 3.6), JSON.stringify(p));
  const straight = Buffer.from(read(r));

  slow = 400;
  const id = (await ui({ cmd: 'add', info: { url: `${B}/one.m3u8`, type: 'hls', filename: 'paused.ts', connections: 1 } })).id;
  for (const n of [2, 5]) { await wait(id, x => x.hls && x.hls.done >= n); await ui({ cmd: 'pause', id }); await wait(id, x => x.status === 'paused'); await ui({ cmd: 'resume', id }); }
  r = await wait(id);
  slow = 0;
  check('paused twice: same file', r.status === 'completed' && Buffer.from(read(r)).equals(straight), r.error || '');

  r = await get({ url: `${B}/two.m3u8`, type: 'hls', filename: 'two.ts' });
  p = r.status === 'completed' ? await play(r) : {};
  check('separate sound joined', r.filename === 'two.mp4' && whole(r) && good(p, 3.6), JSON.stringify(p) + (r.error || ''));

  liveStart = Date.now();
  r = await get({ url: `${B}/live.m3u8`, type: 'hls', filename: 'live.ts', live: true, from: 100 });
  p = r.status === 'completed' ? await play(r) : {};
  check('live recording saved as .mp4', r.filename === 'live.mp4' && good(p, 3.6) && whole(r), `${r.status} ${r.error || ''} ${JSON.stringify(p)}`);

  r = await get({ url: `${B}/dolby.m3u8`, type: 'hls', filename: 'dolby.ts' });
  check('Dolby sound: stays .ts, unchanged', r.filename === 'dolby.ts' && Buffer.from(read(r)).equals(Buffer.concat(dolby.ts)), r.error || '');
  await ui({ cmd: 'setSettings', settings: { tsToMp4: false } });
  r = await get({ url: `${B}/one.m3u8`, type: 'hls', filename: 'off.ts' });
  check('turned off: stays .ts, unchanged', r.filename === 'off.ts' && Buffer.from(read(r)).equals(Buffer.concat(src.ts)));

  r = await get({ url: `${B}/w.mpd`, type: 'dash', filename: 'clip.mp4' });
  p = r.status === 'completed' ? await play(r) : {};
  check('WebM picture and sound joined', r.filename === 'clip.webm' && good(p, 4.15), `${r.filename} ${r.error || ''} ${JSON.stringify(p)}`);
  const joined = Buffer.from(read(r));
  slow = 300;
  const wid = (await ui({ cmd: 'add', info: { url: `${B}/w.mpd`, type: 'dash', filename: 'clip2.webm', connections: 1 } })).id;
  await wait(wid, x => x.hls && x.hls.done >= 5); await ui({ cmd: 'pause', id: wid }); await wait(wid, x => x.status === 'paused'); await ui({ cmd: 'resume', id: wid });
  r = await wait(wid);
  p = r.status === 'completed' ? await play(r) : {};
  const blocks = b => [1, 2].map(t => readBlocks(new Uint8Array(b), t, 1e6).map(x => `${x.time}:${x.data.length}`).join()).join('|');
  check('WebM paused and resumed: nothing lost', r.status === 'completed' && blocks(read(r)) === blocks(joined) && good(p, 4.15), `${r.error || ''} ${JSON.stringify(p)}`);
  const errs = h.logs.filter(l => !/Failed to load resource/.test(l));
  check('no errors in the pages', !errs.length, errs.slice(0, 5).join('\n'));
} catch (e) { console.log('ERROR', e.stack); failures++; }
h.kill(); server.close(); server.closeAllConnections();
console.log(failures ? `${failures} FAILED` : 'ALL PASSED');
process.exit(failures ? 1 : 0);
