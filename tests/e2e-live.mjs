// Records endless live streams from a local server in real Chrome.
// Independent parts that can run at the same time: hls, trouble, dash.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { launch, sleep } from './harness.mjs';

const [EXT, WORK, MEDIA, PART = 'hls'] = process.argv.slice(2);
const mp4 = await import(pathToFileURL(EXT + '/lib/mp4.js').href);
let failures = 0;
const check = (n, ok, x = '') => { console.log(`${ok ? 'PASS' : 'FAIL'} ${n} ${x}`); if (!ok) failures++; };

// ---- endless media: a 4 s recording looped, about two fragments per second
const LOOP = 4;
function track(file) {
  const u8 = new Uint8Array(fs.readFileSync(path.join(MEDIA, file)));
  const b = mp4.readBoxes(u8);
  const init = mp4.cleanInit(u8);
  const scale = Object.values(mp4.trackTimescales(init))[0];
  const frags = [];
  b.forEach((x, i) => { if (x.type === 'moof') frags.push(Buffer.from(u8.subarray(x.start, b[i + 1].end))); });
  const defs = mp4.defaultDurations(init);
  const list = frags.map(buf => ({ buf, span: Object.values(mp4.timeSpans(new Uint8Array(buf), null, defs))[0] })).filter(f => f.span.end <= LOOP * scale * 1.02);
  return { init: Buffer.from(init), scale, defs, list, n: list.length };
}
const T = { v: track('video.mp4'), a: track('audio.mp4') };
const hash = b => crypto.createHash('md5').update(b).digest('hex');
const mdat = b => b.subarray(b.readUInt32BE(0));
for (const t of Object.values(T)) t.ids = new Map(t.list.map((f, i) => [hash(mdat(f.buf)), i]));
const startOf = (t, i) => Math.floor(i / t.n) * LOOP + t.list[i % t.n].span.start / t.scale;
const durOf = (t, i) => startOf(t, i + 1) - startOf(t, i);
function fragment(t, i, clock) {
  const b = Buffer.from(t.list[i % t.n].buf), p = b.indexOf('tfdt');
  const v = Math.round((startOf(t, i) + clock) * t.scale);
  if (b[p + 4] === 1) b.writeBigUInt64BE(BigInt(v), p + 8); else b.writeUInt32BE(v, p + 8);
  return b;
}
const available = (t, sec) => { let i = 0; while (startOf(t, i + 1) <= sec) i++; return i; }; // finished fragments
// The advert has other codec settings, like real ad servers.
const adInit = Buffer.from(T.v.init); adInit[adInit.indexOf('avcC') + 6] ^= 1;

const KEYS = [crypto.randomBytes(16), crypto.randomBytes(16)];
const tsSeg = i => { const b = Buffer.alloc(188 * 40); for (let p = 0; p < 40; p++) { b[p * 188] = 0x47; b[p * 188 + 1] = 0x1f; b[p * 188 + 2] = 0xff; b.writeUInt32BE(i, p * 188 + 4); } return b; };

const born = Date.now();
const now = () => (Date.now() - born) / 1000 + 30; // the broadcast began 30 s ago
const CLOCK = 90000; // seconds on the stream's own clock when it began
const st = { ended: {}, down: {}, hits: {} };
const outputs = {};

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x'), p = u.pathname;
  let m;
  const text = (s, type = 'application/vnd.apple.mpegurl') => { res.setHeader('Content-Type', type); res.end(s); };
  const no = code => { res.writeHead(code); res.end(); };
  if (p === '/play.html') return text('<video id=v muted playsinline></video>', 'text/html');
  if ((m = /^\/out\/(\w+)/.exec(p))) {
    const b = fs.readFileSync(outputs[m[1]]), r = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
    const s = r ? +r[1] : 0, e = r && r[2] ? +r[2] : b.length - 1;
    res.writeHead(r ? 206 : 200, { 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes', 'Content-Length': e - s + 1, ...(r ? { 'Content-Range': `bytes ${s}-${e}/${b.length}` } : {}) });
    return res.end(b.subarray(s, e + 1));
  }
  if (p === '/slow.bin') { res.writeHead(200, { 'Content-Length': 1e7 }); const iv = setInterval(() => res.destroyed ? clearInterval(iv) : res.write(Buffer.alloc(2000)), 200); return; }
  if (!(m = /^\/(\w+)\/(.+)$/.exec(p))) return no(404);
  const [, ch, file] = m;
  if (st.down[ch]) return req.socket.destroy();
  const sec = st.ended[ch] ? Math.min(now(), st.ended[ch]) : now();
  const token = ch === 'token' ? String(Math.floor(now() / 6)) : ''; // addresses die every 6 s

  if (file === 'master.m3u8') return text('#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",LANGUAGE="en",DEFAULT=YES,URI="a.m3u8' + (token && '?t=' + token) + '"\n' +
    '#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=640x360,CODECS="avc1.42E01E,mp4a.40.2",AUDIO="aud"\nhigh.m3u8' + (token && '?t=' + token) + '\n' +
    '#EXT-X-STREAM-INF:BANDWIDTH=1000000,RESOLUTION=320x180,CODECS="avc1.42E01E,mp4a.40.2",AUDIO="aud"\nv.m3u8' + (token && '?t=' + token) + '\n');
  if ((m = /^(v|a)\.m3u8$/.exec(file))) {
    if (token && u.searchParams.get('t') !== token) return no(403);
    const t = T[m[1]], hi = available(t, sec), lo = ch === 'dvr' ? 0 : available(t, sec - 12);
    let s = `#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:1\n#EXT-X-MEDIA-SEQUENCE:${lo}\n`;
    let disc = 0, body = '', map = null;
    const phase = i => (ch !== 'ads' ? 0 : startOf(t, i) < 44 ? 0 : startOf(t, i) < 48 ? 1 : 2); // advert from 44 s to 48 s
    for (let i = 0; i < hi; i++) {
      const ph = phase(i), newMap = ph === 1 && m[1] === 'v' ? 'ad.mp4' : `${m[1]}.mp4`;
      if (i && ph !== phase(i - 1)) { if (i < lo) disc++; else body += '#EXT-X-DISCONTINUITY\n'; }
      if (i < lo) continue;
      if (newMap !== map) { body += `#EXT-X-MAP:URI="${newMap}"\n`; map = newMap; }
      body += `#EXTINF:${durOf(t, i).toFixed(3)},\n${m[1]}${i}.m4s?p=${ph}\n`;
    }
    return text(s + `#EXT-X-DISCONTINUITY-SEQUENCE:${disc}\n` + body + (st.ended[ch] && now() > st.ended[ch] ? '#EXT-X-ENDLIST\n' : ''));
  }
  if ((m = /^(v|a|ad)\.mp4$/.exec(file))) return res.end(m[1] === 'ad' ? adInit : T[m[1]].init);
  if ((m = /^(v|a)(\d+)\.m4s$/.exec(file))) {
    if (ch === 'holes' && +m[2] % 7 === 3) return no(404);
    if (startOf(T[m[1]], +m[2] + 1) > now() + 0.02) { st.early = (st.early || 0) + 1; return no(404); }
    // After each discontinuity the clock restarts somewhere else.
    return res.end(fragment(T[m[1]], +m[2], [CLOCK, 7, 500000][u.searchParams.get('p') || 0]));
  }
  // Encrypted transport stream, one-second segments, new key every four.
  if (file === 'ts.m3u8') {
    const hi = Math.floor(sec), lo = hi - 8;
    let s = `#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXT-X-MEDIA-SEQUENCE:${lo}\n`;
    for (let i = lo; i < hi; i++) s += `#EXT-X-KEY:METHOD=AES-128,URI="k${Math.floor(i / 4) % 2}?${Math.floor(i / 4)}"\n#EXTINF:1,\n${i}.ts\n`;
    return text(s);
  }
  if ((m = /^k(\d)$/.exec(file))) return res.end(KEYS[m[1]]);
  if ((m = /^(\d+)\.ts$/.exec(file))) {
    const iv = Buffer.alloc(16); iv.writeUInt32BE(+m[1], 12);
    const c = crypto.createCipheriv('aes-128-cbc', KEYS[Math.floor(m[1] / 4) % 2], iv);
    return res.end(Buffer.concat([c.update(tsSeg(+m[1])), c.final()]));
  }
  if (file === 'live.mpd') {
    // Channel "time" lists segments and switches to a second period at 44 s; "number" is computed from the clock.
    const reps = { v: '<Representation id="v" bandwidth="900000" width="320" height="180" codecs="avc1.42E01E"/>', a: '<Representation id="a" bandwidth="128000" codecs="mp4a.40.2"/>' };
    const set = (k, inner) => `<AdaptationSet mimeType="${k === 'v' ? 'video' : 'audio'}/mp4">${inner}${reps[k]}</AdaptationSet>`;
    const SPLIT = 44;
    const over = st.ended[ch] && now() > st.ended[ch];
    const lists = [[0, SPLIT, 0], [SPLIT, 1e9, 1]].filter(([a]) => sec > a + 1).map(([a, b, ph]) => {
      const sets = ['v', 'a'].map(k => {
        const t = T[k]; let S = '', first = null;
        for (let i = available(t, sec - 12); i < available(t, sec); i++) {
          if (startOf(t, i) < a - 0.001 || startOf(t, i) >= b - 0.001) continue;
          if (first === null) first = i;
          S += `<S t="${Math.round((startOf(t, i) - a) * t.scale)}" d="${Math.round(durOf(t, i) * t.scale)}"/>`;
        }
        return first === null ? '' : set(k, `<SegmentTemplate timescale="${t.scale}" initialization="$RepresentationID$.mp4" media="$RepresentationID$$Number$.m4s?p=${ph}" startNumber="${first}"><SegmentTimeline>${S}</SegmentTimeline></SegmentTemplate>`);
      });
      return `<Period id="p${ph}" start="PT${a}S">${sets.join('')}</Period>`;
    });
    // Server clock is 1 hour ahead of the computer's: the recorder must follow the Date header.
    if (ch === 'number') res.setHeader('Date', new Date(Date.now() + 3600e3).toUTCString());
    const body = ch === 'time' ? lists.join('') : `<Period id="p" start="PT0S">${['v', 'a'].map(k => set(k, `<SegmentTemplate timescale="1000" duration="${LOOP * 1000}" initialization="$RepresentationID$.mp4" media="$RepresentationID$/n$Number$.m4s" startNumber="0"/>`)).join('')}</Period>`;
    return text(`<?xml version="1.0"?><MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="${over ? 'static' : 'dynamic'}" ${over ? `mediaPresentationDuration="PT${sec}S"` : 'minimumUpdatePeriod="PT1S"'} timeShiftBufferDepth="PT12S" availabilityStartTime="${new Date(born - 30000 + (ch === 'number' ? 3600e3 : 0)).toISOString()}">${body}</MPD>`, 'application/dash+xml');
  }
  if ((m = /^(v|a)\/n(\d+)\.m4s$/.exec(file))) { // a whole loop per segment
    const t = T[m[1]], k = +m[2];
    if ((k + 1) * LOOP > now() + 1.1) { st.early = (st.early || 0) + 1; return no(404); }
    return res.end(Buffer.concat(t.list.map((_, i) => fragment(t, k * t.n + i, CLOCK))));
  }
  no(404);
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

// ---- reading a finished recording
function inspect(file) {
  const u8 = new Uint8Array(fs.readFileSync(file)), buf = Buffer.from(u8.buffer);
  const boxes = mp4.readBoxes(u8);
  const init = u8.slice(0, boxes.find(b => b.type === 'moof').start);
  const scales = mp4.trackTimescales(init), defs = mp4.defaultDurations(init);
  const out = { v: [], a: [], whole: boxes.at(-1).end === u8.length };
  for (let i = 0; i < boxes.length; i++) {
    if (boxes[i].type !== 'moof') continue;
    const [[id, s]] = Object.entries(mp4.timeSpans(u8.subarray(boxes[i].start, boxes[i].end), null, defs));
    const k = id === '1' ? 'v' : 'a';
    out[k].push({ n: T[k].ids.get(hash(buf.subarray(boxes[i + 1].start, boxes[i + 1].end))), start: s.start / scales[id], end: s.end / scales[id] });
  }
  for (const k of ['v', 'a']) {
    const l = out[k];
    l.holes = l.filter((x, i) => i && (l[i - 1].n + 1) % T[k].n !== x.n).length;
    // The looped clip itself has a short seam where it starts over; anything beyond that is ours.
    const seam = LOOP - T[k].list.at(-1).span.end / T[k].scale;
    l.jump = Math.max(...l.slice(1).map((x, i) => Math.abs(x.start - l[i].end - (x.n === 0 ? seam : 0))));
    l.back = l.slice(1).filter((x, i) => x.start < l[i].start).length;
    l.unknown = l.filter(x => x.n === undefined).length;
  }
  // Distance between a picture fragment and the sound of the same moment, versus the source.
  out.drift = Math.max(...out.v.map(x => {
    // Best of the sounds around it: next to a cut, the nearest one can belong to the other side.
    return Math.min(...out.a.filter(y => y.n !== undefined && Math.abs(y.start - x.start) < 1.2).map(y => {
      const want = T.v.list[x.n].span.start / T.v.scale - T.a.list[y.n].span.start / T.a.scale;
      const d = Math.abs((x.start - y.start - want) % LOOP);
      return Math.min(d, LOOP - d);
    }));
  }));
  out.first = Math.min(out.v[0].start, out.a[0].start);
  return out;
}
for (const [k, t] of Object.entries(T)) if (LOOP - t.list.at(-1).span.end / t.scale > 1) { console.log(`ERROR test clip ${k} is too short`); process.exit(1); }
const brief = o => `${o.v.length}+${o.a.length} pieces, first ${o.first.toFixed(3)}, holes ${o.v.holes}/${o.a.holes}, largest jump ${o.v.jump.toFixed(3)}/${o.a.jump.toFixed(3)}, drift ${o.drift.toFixed(3)}, unknown ${o.v.unknown}/${o.a.unknown}, back ${o.v.back}/${o.a.back}`;
const clean = (o, jump = 0.12) => o.whole && !o.v.unknown && !o.a.unknown && !o.v.holes && !o.a.holes && !o.v.back && !o.a.back && o.first === 0 && o.v.jump < jump && o.a.jump < jump && o.drift < 0.05;

let h = await launch(EXT, WORK), mgr, play;
const ui = cmd => h.evalIn(mgr, `chrome.runtime.sendMessage(${JSON.stringify(cmd)})`);
const get = async id => (await ui({ cmd: 'get', id })).rec;
const add = async (url, info = {}, start = true) => (await ui({ cmd: 'add', info: { url: base + url, type: /mpd/.test(url) ? 'dash' : 'hls', filename: url.replace(/\W+/g, '-') + '.mp4', nameLocked: true, ...info }, start })).id;
async function until(fn, ms) { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v || Date.now() > end) return v; await sleep(200); } }
const recorded = (id, s, ms = 20000) => until(async () => { const r = await get(id); return (r.hls.seconds >= s || r.status === 'error') && r; }, ms);
const done = async (id, ms = 20000) => (await until(async () => { const r = await get(id); return ['completed', 'error'].includes(r.status) && r; }, ms)) || get(id);
const variant = ch => ({ variantUrl: `${base}/${ch}/v.m3u8` });
async function playback(file) {
  outputs.f = file;
  await h.cdp('Page.bringToFront', {}, play);
  return h.evalIn(play, `(async () => { const v = document.getElementById('v'); v.src = '/out/f?' + Math.random();
    await new Promise(r => { v.onloadedmetadata = r; v.onerror = r; setTimeout(r, 6000); });
    if (v.error) return { error: v.error.message }; v.play().catch(() => {}); await new Promise(r => setTimeout(r, 1500));
    const mid = { w: v.videoWidth, dur: v.duration, t: v.currentTime, audio: v.webkitAudioDecodedByteCount };
    v.currentTime = v.duration * 0.7; await new Promise(r => { v.onseeked = r; setTimeout(r, 4000); }); return { ...mid, seek: v.currentTime, ready: v.readyState }; })()`);
}
const setup = async () => {
  mgr = await h.open(`chrome-extension://${h.extId}/manager.html`);
  play = await h.open(`${base}/play.html`);
};
const shot = async (sid, name, w, ht) => {
  await h.cdp('Emulation.setDeviceMetricsOverride', { width: w, height: ht, deviceScaleFactor: 1, mobile: false }, sid); await sleep(300);
  fs.writeFileSync(path.join(WORK, name), Buffer.from((await h.cdp('Page.captureScreenshot', { format: 'png' }, sid)).data, 'base64'));
};

const parts = {
  async hls() {
    await ui({ cmd: 'setSettings', settings: { maxActive: 1 } });
    const slow = (await ui({ cmd: 'add', info: { url: base + '/slow.bin', filename: 'slow.bin', nameLocked: true }, start: true })).id;
    await until(async () => (await get(slow)).status === 'downloading', 8000);
    const id = await add('/plain/master.m3u8', { ...variant('plain'), live: true });
    const mid = await recorded(id, 5);
    check('recording runs even when all download slots are taken', mid.status === 'downloading' && mid.hls.live, `${mid.status} ${mid.error || ''}`);
    const all = await add('/dvr/master.m3u8', { ...variant('dvr'), live: true });
    const ts = await add('/enc/ts.m3u8', { live: true });
    const limited = await add('/plain/master.m3u8', { ...variant('plain'), live: true, limitMin: 0.1 });

    // Windows, while recording.
    const pg = await h.open(`chrome-extension://${h.extId}/progress.html?id=${id}`);
    const label = await h.evalIn(pg, `[document.getElementById('status').textContent, document.getElementById('finish').hidden, document.getElementById('finish').textContent].join('|')`);
    check('progress window: time recorded, Stop and save', /^Recording \d+s\|false\|Stop and save$/.test(label), label);
    await shot(pg, 'shot-progress.png', 560, 420);
    await ui({ cmd: 'openDialog', info: { url: `${base}/plain/v.m3u8`, type: 'hls' } });
    const tab = await until(async () => (await h.cdp('Target.getTargets')).targetInfos.find(t => t.url.includes('dialog.html')), 5000);
    const dlg = await h.attach(tab.targetId);
    await until(() => h.evalIn(dlg, `document.getElementById('live-row')?.hidden === false`), 5000);
    const d = await h.evalIn(dlg, `[document.getElementById('start').textContent, document.getElementById('live-from').value, document.getElementById('live-limit').options.length].join('|')`);
    check('dialog offers recording', d === 'Start recording|now|9', d);
    await shot(dlg, 'shot-dialog.png', 640, 400);
    await h.evalIn(dlg, `document.getElementById('start').click(), true`); await sleep(1500);
    const viaDialog = (await ui({ cmd: 'list' })).downloads.find(r => r.url.endsWith('/plain/v.m3u8'));
    check('dialog starts a recording', viaDialog && viaDialog.hls.live && viaDialog.hls.from === 'now');

    await recorded(id, 9);
    await h.evalIn(pg, `document.getElementById('finish').click(), true`);
    const r = await done(id);
    check('Stop and save gives a finished file', r.status === 'completed' && r.hls.endReason === 'Stopped by you' && r.hls.missed === 0, r.error || `${r.filename} ${r.size} bytes`);
    const o = inspect(r.localPath);
    check('nothing missing or repeated; starts at zero; in sync', clean(o), brief(o));
    check('recorded from now, not from the back of the window', o.v.length < 26, o.v.length);
    await sleep(500);
    const fin = await h.evalIn(pg, `[document.getElementById('done-title').textContent, document.getElementById('done-note').textContent].join('|')`);
    check('window says what happened', fin === 'Recording saved|Stopped by you', fin);

    const ra = await get(all);
    check('stream whose beginning is still there: recorded from the beginning', ra.hls.seconds > 32, ra.hls.seconds);
    // Toolbar Stop in the manager = stop and save.
    await h.cdp('Page.bringToFront', {}, mgr);
    await h.evalIn(mgr, `(() => { const e = t => document.querySelector('tr[data-id="${all}"]').dispatchEvent(new MouseEvent(t, { bubbles: true, button: 0 })); e('mousedown'); document.querySelector('.toolbar [data-act=pause]').click(); return true; })()`);
    const rb = await done(all), ob = inspect(rb.localPath);
    check('manager Stop saves the recording', rb.status === 'completed' && clean(ob), brief(ob));
    const pb = await playback(rb.localPath);
    check('plays with sound, knows its length, seeks', pb.w === 320 && pb.t > 0.5 && pb.audio > 0 && Math.abs(pb.dur - rb.hls.seconds) < 2 && pb.seek > pb.dur * 0.6 && pb.ready >= 2, JSON.stringify(pb));

    const rl = await done(limited);
    check('time limit stops it', rl.status === 'completed' && rl.hls.endReason === 'Time limit reached' && rl.hls.seconds >= 6 && rl.hls.seconds < 6 + Math.max(...T.v.list.map((f, i) => durOf(T.v, i))) + 0.05, `${rl.hls.endReason} ${rl.hls.seconds}`);
    const before = await get(ts);
    await ui({ cmd: 'finish', id: ts });
    const rt = await done(ts), b = fs.readFileSync(rt.localPath);
    const nums = []; for (let p = 4; p < b.length; p += 188 * 40) nums.push(b.readUInt32BE(p));
    check('encrypted TS with changing keys: exact and in order', rt.status === 'completed' && rt.filename.endsWith('.ts') && nums.length >= before.hls.done && b.equals(Buffer.concat(nums.map((_, i) => tsSeg(nums[0] + i)))), `${nums[0]}..${nums.at(-1)}`);
    await ui({ cmd: 'pauseAll' });
    const rv = await done(viaDialog.id);
    check('Stop all saves recordings', rv.status === 'completed' && (await get(slow)).status === 'paused', rv.error || rv.status);
  },

  async trouble() {
    await ui({ cmd: 'setSettings', settings: { liveIdleMs: 5000 } });
    const ads = await add('/ads/master.m3u8', variant('ads')); // running well before the advert
    const holes = await add('/holes/master.m3u8', variant('holes'));
    const token = await add('/token/master.m3u8', { variantUrl: `${base}/token/v.m3u8?t=${Math.floor(now() / 6)}` });
    const gone = await add('/gone/master.m3u8', variant('gone'));
    const pause = await add('/pause/master.m3u8', variant('pause'));
    await recorded(pause, 3);
    await ui({ cmd: 'pause', id: pause });
    const p1 = await get(pause), pausedAt = now();
    check('recording can be paused', p1.status === 'paused' && p1.hls.seconds >= 3, `${p1.hls.seconds}s`);
    st.ended.gone = now() + 1;
    const g = await done(gone);
    check('ends by itself when the stream ends', g.status === 'completed' && g.hls.endReason === 'The stream ended' && clean(inspect(g.localPath)), g.error || `${g.hls.endReason}, ${brief(inspect(g.localPath))}`);
    await recorded(token, 13, 25000);
    await ui({ cmd: 'finish', id: token });
    const t = await done(token), ot = inspect(t.localPath);
    check('addresses that expire are looked up again, same quality', t.status === 'completed' && t.hls.missed === 0 && clean(ot) && /180p/.test(t.hls.quality), `${t.error || ''} missed ${t.hls.missed}, ${brief(ot)}`);
    await until(() => now() > 54, 30000);
    await ui({ cmd: 'finish', id: ads });
    const a = await done(ads), oa = inspect(a.localPath);
    // The advert's picture cannot be stored, so about 4 s of still picture stay in its place.
    const cut = oa.v.slice(1).filter((x, i) => x.start - oa.v[i].end > 0.6).length;
    check('advert with other codec and restarted clocks: rest intact and in sync', a.status === 'completed' && !oa.v.back && !oa.a.back && oa.drift < 0.06 && cut <= 1 && oa.v.at(-1).end < a.hls.seconds + 8, `${brief(oa)}, missed ${a.hls.missed}, ends ${oa.v.at(-1).end.toFixed(1)}`);
    const pa = await playback(a.localPath);
    check('advert recording plays and seeks', !pa.error && pa.audio > 0 && pa.ready >= 2 && pa.seek > pa.dur * 0.6, JSON.stringify(pa));

    // Paused past the 12 s window, so there is a real gap to close.
    await sleep(Math.max(0, pausedAt + 16 - now()) * 1000);
    await ui({ cmd: 'resume', id: pause });
    await recorded(pause, p1.hls.seconds + 4);
    await ui({ cmd: 'finish', id: pause });
    const p = await done(pause), op = inspect(p.localPath);
    // Sound may come back up to one picture piece earlier; the gap itself (4 s or more) must be gone.
    const piece = Math.max(...T.v.list.map((_, i) => durOf(T.v, i))) + 0.15;
    check('pause and resume: gap closed, still in sync', p.status === 'completed' && p.hls.missed > 0 && op.v.holes <= 1 && op.a.holes <= 1 && !op.v.back && op.v.jump < Math.max(0.7, piece) && op.a.jump < 0.7 && piece < 3.5 && op.drift < 0.05, `${p.error || ''} ${brief(op)}, missed ${p.hls.missed}`);

    // Network drops for longer than the limit while recording.
    st.down.holes = true;
    const o = await done(holes, 45000);
    check('connection lost: what was recorded is saved', o.status === 'completed' && o.hls.endReason === 'The connection was lost' && o.hls.missed > 2, o.error || `${o.hls.endReason}, missed ${o.hls.missed}`);
    const oh = inspect(o.localPath);
    check('missing pieces do not break the file', oh.whole && oh.drift < 0.05 && !oh.v.back, brief(oh));

    // Crash while recording; then save without the server.
    const crash = await add('/crash/master.m3u8', variant('crash'));
    await recorded(crash, 5); await sleep(1800);
    h.kill(); await h.exited; await sleep(1200);
    h = await launch(EXT, WORK, { keep: true });
    await setup();
    st.down.crash = true;
    const c1 = await get(crash);
    check('after a crash the recording is still there', c1.status === 'paused' && c1.hls.seconds >= 5, `${c1.status} ${c1.hls.seconds}`);
    await ui({ cmd: 'finish', id: crash });
    const c = await done(crash), oc = inspect(c.localPath);
    check('it can be saved without the server', c.status === 'completed' && clean(oc), c.error || brief(oc));

    // Scheduler: the stop time ends a recording and saves it.
    const hhmm = t => { const d = new Date(t); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };
    const sch = await add('/sched/master.m3u8', variant('sched'), false);
    await ui({ cmd: 'setSettings', settings: { schedule: true, schedStopOn: true, schedStart: hhmm(Date.now() - 300000), schedStop: hhmm(Date.now() + 3600000) } });
    const s1 = await recorded(sch, 3);
    await ui({ cmd: 'setSettings', settings: { schedStart: hhmm(Date.now() + 3600000), schedStop: hhmm(Date.now() + 7200000) } });
    const s = await done(sch);
    check('scheduled recording: starts and is saved at the stop time', s1.hls.seconds >= 3 && s.status === 'completed' && clean(inspect(s.localPath)), s.error || s.status);
  },

  async dash() {
    const time = await add('/time/live.mpd');
    const number = await add('/number/live.mpd');
    const vis = (await h.cdp('Target.getTargets')).targetInfos.find(t => t.url.includes('offscreen.html'));
    const v = await h.evalIn(await h.attach(vis.targetId), 'document.visibilityState');
    check('engine page counts as visible, so its timers are not slowed down', v === 'visible', v);
    await recorded(time, 14, 25000);
    await until(() => now() > 50, 25000); // well into the second period
    st.ended.time = now() + 1;
    const r = await done(time);
    const o = r.localPath && inspect(r.localPath);
    check('live DASH across a period change, until it ends', r.status === 'completed' && r.hls.endReason === 'The stream ended' && r.hls.missed === 0 && clean(o, 0.45), r.error || `${r.hls.endReason}, missed ${r.hls.missed}, ${brief(o)}`);
    check('both periods are in it', /^0\/p0,0\/p1$/.test(Object.keys(r.hls.clock.offsets).join()), Object.keys(r.hls.clock.offsets).join());
    const pb = await playback(r.localPath);
    check('plays with sound, knows its length, seeks', pb.w === 320 && pb.t > 0.5 && pb.audio > 0 && Math.abs(pb.dur - r.hls.seconds) < 2 && pb.seek > pb.dur * 0.6, JSON.stringify(pb) + ` recorded ${r.hls.seconds}, picture ends ${o.v.at(-1).end}, sound ${o.a.at(-1).end}, clock ${JSON.stringify(r.hls.clock)}`);
    await recorded(number, 16, 20000);
    await ui({ cmd: 'finish', id: number });
    const n = await done(number), on = n.localPath && inspect(n.localPath);
    check('live DASH numbered by the server\'s clock', n.status === 'completed' && n.hls.missed === 0 && clean(on), n.error || `missed ${n.hls.missed}, ${brief(on)}`);
    check('no segment requested before it existed', !st.early, st.early || 0);
    const p = await ui({ cmd: 'probe', url: `${base}/time/live.mpd`, type: 'dash' });
    check('ended stream is an ordinary one again', p.live === false && p.videos.length === 1);
  }
};

try {
  await setup();
  await ui({ cmd: 'setSettings', settings: { showDialog: false, showProgress: false, showComplete: false, notify: false, connections: 4 } });
  await parts[PART]();
} catch (e) { console.log('ERROR', e.stack); failures++; } finally {
  if (h.logs.length) console.log('--- console ---\n' + [...new Set(h.logs)].slice(0, 15).join('\n'));
  h.kill(); server.close();
  console.log(failures ? `${failures} FAILED` : 'ALL PASSED');
  process.exit(failures ? 1 : 0);
}
