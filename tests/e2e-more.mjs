// Sound only, mirrors, automatic retry, queue order, duplicates, speed by the hour,
// "all finished" and the update notice, in Chrome. Parts "sound" and "rest" are independent.
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { launch, sleep } from './harness.mjs';
import { makeSegments, samplesOf } from './ts-mux.mjs';
import { plainMp4, muxedFragments } from './mp4-mux.mjs';

const [EXT, WORK, MEDIA, PART] = process.argv.slice(2);
const vf = path.join(MEDIA, 'video.mp4'), af = path.join(MEDIA, 'audio.mp4');
const FILE = crypto.randomBytes(3e6), OTHER = crypto.randomBytes(3e6);
const plain = plainMp4(vf, af, { pad: 300000 }), frag = muxedFragments(vf, af, { count: 6, style: 'absolute' }), ts = makeSegments(vf, af, { count: 6 });
const fragFile = Buffer.concat([frag.init, ...frag.segs.map(s => s.data)]);
const hits = {}, order = [];
let dead = false, busy = false, sent = 0, release = 'v9.8.7', pace = 0;

const server = http.createServer(async (req, res) => {
  const p = new URL(req.url, 'http://x').pathname;
  hits[p] = (hits[p] || 0) + 1;
  const send = async (buf, type = 'application/octet-stream', slow = 0) => {
    const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
    const s = m ? +m[1] : 0, e = m && m[2] ? Math.min(+m[2], buf.length - 1) : buf.length - 1;
    res.writeHead(m ? 206 : 200, { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Content-Length': e - s + 1, ...(m ? { 'Content-Range': `bytes ${s}-${e}/${buf.length}` } : {}) });
    for (let o = s; o <= e; o += 16384) {
      if (res.destroyed) return;
      const piece = buf.subarray(o, Math.min(o + 16384, e + 1));
      sent += piece.length;
      res.write(piece);
      if (slow) await sleep(slow);
      if (dead && p === '/main.bin') return res.destroy();
      if (busy && p === '/busy.bin') return res.destroy();
    }
    res.end();
  };
  const list = (n, name, extra = '') => `#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:1\n${extra}${[...Array(n).keys()].map(name).join('\n')}\n#EXT-X-ENDLIST\n`;
  if (p === '/main.bin') { if (dead) { res.writeHead(404); return res.end(); } return send(FILE, undefined, 60); }
  if (p === '/gone.bin') { res.writeHead(404); return res.end(); }
  if (p === '/mirror.bin') return send(FILE);
  if (p === '/wrong.bin') return send(OTHER);
  if (p === '/busy.bin') { if (busy) { res.writeHead(503); return res.end(); } return send(FILE, undefined, 40); }
  if (p.startsWith('/q/')) { order.push(p.slice(3)); return send(Buffer.from(p), undefined, 250); }
  if (p === '/slow.bin') return send(FILE, undefined, pace);
  if (p === '/plain.mp4') return send(plain.file, 'video/mp4');
  if (p === '/release') { res.setHeader('Content-Type', 'application/json'); hits.ua = JSON.stringify(req.headers); return res.end(JSON.stringify({ tag_name: release })); }
  if (p === '/ts.m3u8') return res.end(list(6, i => `#EXTINF:0.6,\nts/${i}.ts`));
  if (p.startsWith('/ts/')) return send(ts.ts[parseInt(p.slice(4), 10)], 'video/mp2t');
  if (p === '/frag.m3u8') return res.end(list(6, i => `#EXTINF:0.6,\n#EXT-X-BYTERANGE:${frag.segs[i].data.length}@${frag.segs[i].at}\nfrag.mp4`, `#EXT-X-MAP:URI="frag.mp4",BYTERANGE="${frag.init.length}@0"\n`));
  if (p === '/frag.mp4') return send(fragFile, 'video/mp4');
  if (p === '/two.m3u8') return res.end('#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="English",DEFAULT=YES,URI="sound.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=500000,RESOLUTION=320x180,CODECS="avc1.42e01e,mp4a.40.2",AUDIO="a"\nts.m3u8\n');
  if (p === '/sound.m3u8') return res.end(list(1, () => '#EXTINF:3.6,\nsound.mp4', '#EXT-X-MAP:URI="sound-init.mp4"\n'));
  if (p === '/sound-init.mp4') return send(Buffer.from(plain.A.init), 'audio/mp4');
  if (p === '/sound.mp4') return send(fs.readFileSync(af), 'audio/mp4');
  if (p === '/av.mpd') {
    const one = (k, extra) => `<AdaptationSet contentType="${k}" mimeType="${k}/mp4"><Representation id="${k}" bandwidth="300000" ${extra}><SegmentList duration="4" timescale="1"><Initialization sourceURL="${k}-init.mp4"/><SegmentURL media="${k}-all.mp4"/></SegmentList></Representation></AdaptationSet>`;
    res.setHeader('Content-Type', 'application/dash+xml');
    return res.end(`<?xml version="1.0"?><MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT4S"><Period>${one('video', 'width="320" height="180" codecs="avc1.42e01e"')}${one('audio', 'codecs="mp4a.40.2"')}</Period></MPD>`);
  }
  if (p === '/video-init.mp4') return send(Buffer.from(plain.V.init), 'video/mp4');
  if (p === '/audio-init.mp4') return send(Buffer.from(plain.A.init), 'audio/mp4');
  if (p === '/video-all.mp4') return send(fs.readFileSync(vf), 'video/mp4');
  if (p === '/audio-all.mp4') return send(fs.readFileSync(af), 'audio/mp4');
  if (p.startsWith('/play/')) return send(fs.readFileSync(path.join(h.dl, decodeURIComponent(p.slice(6)))), 'audio/mp4');
  if (p === '/blank') { res.setHeader('Content-Type', 'text/html'); return res.end('<title>x</title><a id=a href="/wrong.bin">x</a>'); }
  res.writeHead(404); res.end();
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const B = `http://127.0.0.1:${server.address().port}`;

let failures = 0;
const check = (n, ok, x = '') => { console.log(`${ok ? 'PASS' : 'FAIL'} ${n} ${x}`); if (!ok) failures++; };
const h = await launch(EXT, WORK);
try {
  const web = await h.open(`${B}/blank`), m = await h.open(`chrome-extension://${h.extId}/manager.html`); // the manager in front: hidden pages do not redraw
  const ui = msg => h.evalIn(m, `chrome.runtime.sendMessage(${JSON.stringify(msg)})`);
  const js = (s, code) => h.evalIn(s, code);
  const until = async (f, ms = 12000) => { const end = Date.now() + ms; for (;;) { const v = await f(); if (v || Date.now() > end) return v; await sleep(150); } };
  const rec = async id => (await ui({ cmd: 'get', id })).rec;
  const wait = async (id, ok = r => ['completed', 'error'].includes(r.status), ms = 20000) => { await until(async () => ok(await rec(id)), ms); return rec(id); };
  const add = async (info, start = true) => (await ui({ cmd: 'add', info, start })).id;
  const target = async name => { const t = await until(async () => (await h.cdp('Target.getTargets')).targetInfos.find(x => x.url.includes(name))); if (!t) throw new Error('no ' + name); const s = await h.attach(t.targetId); await sleep(700); return s; };
  const dialog = async info => { await ui({ cmd: 'openDialog', info }); return target('dialog.html'); };
  const close = async s => { await js(s, 'window.close()').catch(() => {}); await sleep(300); };
  const set = settings => ui({ cmd: 'setSettings', settings });
  const disk = r => fs.readFileSync(r.localPath);
  const where = r => [...r.savePath.split('/').slice(0, -1), path.basename(r.localPath)].join('/');
  const front = s => h.cdp('Page.bringToFront', {}, s);
  const play = async r => (await front(web), js(web, `new Promise(done => { const a = document.createElement('audio'); a.muted = true; a.src = '/play/' + encodeURIComponent(${JSON.stringify(where(r))}); document.body.append(a);
    a.onerror = () => done({ error: a.error.message }); setTimeout(() => done({ error: 'nothing' }), 8000);
    a.onloadedmetadata = async () => { const duration = a.duration; a.currentTime = 2; await new Promise(x => { a.onseeked = x; }); await a.play(); await new Promise(x => setTimeout(x, 600)); done({ duration, moved: a.currentTime - 2, bytes: a.webkitAudioDecodedByteCount }); }; })`));
  await set({ showDialog: false, showProgress: false, showComplete: false, notify: false, retries: 0, connections: 4, retryUnitMs: 700 });

  let r, d, id;
  if (PART !== 'rest') {
  // ---- sound only
  const frames = r => samplesOf(new Uint8Array(disk(r))).samples;
  const same = (a, b) => a.length === b.length && a.every((x, i) => x.data.equals(b[i].data));
  const sounds = async (label, info, want, len = 3.6) => {
    const r = await wait(await add({ ...info, sound: true }));
    if (r.status !== 'completed') return check(`sound only: ${label}`, false, r.error);
    const got = frames(r), p = await play(r);
    check(`sound only: ${label}`, r.filename.endsWith('.m4a') && same(got, want), `${r.filename} ${got.length} of ${want.length}`);
    check(`sound only: ${label} plays`, !p.error && Math.abs(p.duration - len) < 0.8 && p.moved > 0.2 && p.bytes > 0, JSON.stringify(p));
    return r;
  };
  const all = plain.A.samples;
  await sounds('.ts stream', { url: `${B}/ts.m3u8`, type: 'hls', filename: 'a.ts' }, ts.segs.flatMap(s => s.a));
  await sounds('stream with both in one MP4', { url: `${B}/frag.m3u8`, type: 'hls', filename: 'b.mp4' }, all, 4);
  await sounds('separate sound', { url: `${B}/two.m3u8`, type: 'hls', filename: 'c.mp4' }, all, 4);
  check('the picture playlist is not downloaded for it', !hits['/ts/0.ts'] || hits['/ts/0.ts'] === 1, hits['/ts/0.ts']);
  await sounds('DASH', { url: `${B}/av.mpd`, type: 'dash', filename: 'd.mp4' }, all, 4);
  check('DASH: the picture is not fetched', !hits['/video-all.mp4']);
  sent = 0;
  await sounds('ordinary MP4 file', { url: `${B}/plain.mp4`, type: 'mp4', filename: 'e.mp4' }, all, 4);
  check('ordinary file: most of it is not fetched', sent < plain.file.length / 3, `${sent} of ${plain.file.length}`);
  d = await dialog({ url: `${B}/plain.mp4` });
  await until(() => js(d, `!document.getElementById('what-row').hidden`));
  check('dialog: mirrors can be added to a video file', await js(d, `!document.getElementById('add-mirrors').hidden`));
  await js(d, `(()=>{const w=document.getElementById('what'); w.value='sound'; w.dispatchEvent(new Event('change'));})()`);
  check('dialog: no mirrors or checksum for the sound alone', await js(d, `document.getElementById('add-mirrors').hidden && document.getElementById('checksum').disabled`));
  check('dialog: name changes to .m4a', (await js(d, `document.getElementById('filename').value`)) === 'plain.m4a');
  await js(d, `document.getElementById('start').click()`).catch(() => {});
  r = await until(async () => (await ui({ cmd: 'list' })).downloads.find(x => x.type === 'mp4' && x.filename === 'plain.m4a' && x.status === 'completed'));
  check('dialog: sound only saved as music', !!r && r.savePath.startsWith('Music/') && same(frames(r), all));
  d = await dialog({ url: `${B}/two.m3u8`, type: 'hls' });
  await until(() => js(d, `!document.getElementById('what-row').hidden`));
  check('dialog: picture and sound by default', (await js(d, `['quality-row','audio-row'].map(x=>document.getElementById(x).hidden).join() + document.getElementById('filename').value`)) === 'false,falsetwo.mp4');
  await js(d, `(()=>{const w=document.getElementById('what'); w.value='sound'; w.dispatchEvent(new Event('change'));})()`);
  check('dialog: no quality to choose for separate sound', (await js(d, `document.getElementById('quality-row').hidden + document.getElementById('filename').value`)) === 'truetwo.m4a');
  await close(d);

  // ---- mirrors
  r = await wait(await add({ url: `${B}/gone.bin`, filename: 'm1.bin', mirrors: [`${B}/mirror.bin`] }));
  check('mirror used when the address does not work', r.status === 'completed' && disk(r).equals(FILE) && r.source === `${B}/mirror.bin`, r.error || '');
  id = await add({ url: `${B}/main.bin`, filename: 'm2.bin', mirrors: [`${B}/wrong.bin`, `${B}/mirror.bin`] });
  await wait(id, x => x.downloaded > 400000);
  dead = true;
  r = await wait(id);
  check('mirror used half-way, a different file is not', r.status === 'completed' && disk(r).equals(FILE) && r.source === `${B}/mirror.bin`, `${r.status} ${r.error || ''}`);
  dead = false;
  id = await add({ url: `${B}/main.bin`, filename: 'm3.bin', mirrors: [`${B}/wrong.bin`] });
  await wait(id, x => x.downloaded > 400000);
  dead = true;
  r = await wait(id, x => x.status === 'error' && !x.retryAt);
  check('no good mirror: stops, nothing mixed in', r.status === 'error' && !r.retryAt, r.error);
  dead = false;
  await ui({ cmd: 'remove', id });

  }
  if (PART !== 'sound') {
  // ---- automatic retry
  id = await add({ url: `${B}/busy.bin`, filename: 'later.bin' });
  await wait(id, x => x.downloaded > 400000);
  busy = true;
  r = await wait(id, x => x.status === 'error');
  check('busy server: another attempt is planned', r.retryAt > Date.now() - 1500 && r.tries >= 1, `${r.error}, tries ${r.tries}`);
  check('list shows when', await until(() => js(m, `document.body.innerText.includes('Tries again at')`)));
  r = await wait(id, x => x.tries >= 3 && x.retryAt);
  check('waiting times get longer', r.tries >= 3 && r.retryAt - r.lastTry > 2500, `${r.tries} tries, ${r.retryAt - r.lastTry} ms`);
  const kept = r.downloaded;
  busy = false;
  r = await wait(id);
  await until(async () => (r = await rec(id)).status === 'completed', 20000);
  check('continues by itself', r.status === 'completed' && disk(r).equals(FILE) && kept > 300000 && !r.retryAt && !r.tries, `${kept} bytes were kept`);
  busy = true;
  id = await add({ url: `${B}/busy.bin`, filename: 'stop.bin' });
  await wait(id, x => !!x.retryAt);
  await ui({ cmd: 'pause', id });
  await sleep(1800);
  r = await rec(id);
  check('Stop ends the attempts', r.status === 'paused' && !r.retryAt);
  await ui({ cmd: 'resume', id });
  await wait(id, x => !!x.retryAt);
  await set({ retryUnitMs: 600000 });
  await ui({ cmd: 'resume', id });
  await until(async () => (r = await rec(id)).retryAt > Date.now() + 60000);
  busy = false;
  await h.evalIn(await target('offscreen.html'), `dispatchEvent(new Event('online')), true`);
  r = await wait(id, x => x.status === 'completed');
  check('internet back: continues at once', r.status === 'completed' && disk(r).equals(FILE), r.status);
  await set({ retryUnitMs: 700 });
  id = await add({ url: `${B}/gone.bin`, filename: 'no.bin' });
  r = await wait(id);
  check('"not found": no pointless attempts', r.status === 'error' && !r.retryAt, r.error);
  await ui({ cmd: 'remove', id });

  // ---- order of the queue
  await set({ maxActive: 1 });
  const q = [];
  for (const n of ['one', 'two', 'three', 'four']) q.push(await add({ url: `${B}/q/${n}` }, false));
  await js(m, `[...document.querySelectorAll('.cat')].find(e => e.dataset.id === 'queued').click()`);
  await sleep(300);
  const shown = () => js(m, `[...document.querySelectorAll('#rows tr')].map(r => r.querySelector('.nm').innerText.trim()).join()`);
  check('queue shown in its order', (await shown()) === 'one,two,three,four', await shown());
  const menu = async (row, label) => {
    await js(m, `(()=>{const e=document.querySelector('tr[data-id="${row}"]'); e.dispatchEvent(new MouseEvent('mousedown',{bubbles:true,button:0})); e.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,clientX:60,clientY:60})); [...document.querySelectorAll('#ctx div')].find(x=>x.textContent===${JSON.stringify(label)}).click();})()`);
    await sleep(400);
  };
  await menu(q[3], 'Download first');
  await menu(q[0], 'Move down');
  await js(m, `document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', altKey: true, bubbles: true }))`);
  await sleep(400);
  check('menu and keys change the order', (await shown()) === 'four,two,three,one', await shown());
  check('place in the queue shown', /Queued · 1/.test(await js(m, `document.querySelector('#rows tr').innerText`)));
  await ui({ cmd: 'resumeAll' });
  for (const x of q) await wait(x);
  check('downloaded in that order', order.join() === 'four,two,three,one', order.join());
  await set({ maxActive: 4 });

  // ---- already in the list
  d = await dialog({ url: `${B}/mirror.bin?x` });
  check('new file: no warning', await js(d, `document.getElementById('dup').hidden`));
  await close(d);
  const done = await wait(await add({ url: `${B}/wrong.bin`, filename: 'twice.bin' }));
  d = await dialog({ url: `${B}/wrong.bin` });
  await until(() => js(d, `!document.getElementById('dup').hidden`));
  check('warning with the date', /You already downloaded this file on/.test(await js(d, `document.getElementById('dup').innerText`)) && (await js(d, `document.getElementById('start').textContent`)) === 'Download again');
  await close(d);
  fs.rmSync(done.localPath);
  await until(() => js(m, `chrome.downloads.search({ id: ${done.chromeDownloadId} }).then(x => !x[0].exists)`), 14000); // Chrome looks every 10 seconds
  d = await dialog({ url: `${B}/wrong.bin` });
  await until(() => js(d, `!document.getElementById('dup').hidden`));
  check('file deleted since: says so, nothing to open', /moved or deleted/.test(await js(d, `document.getElementById('dup').innerText`)) && await js(d, `document.getElementById('dup-go').hidden`), await js(d, `document.getElementById('dup').innerText`));
  await close(d);
  const half = await add({ url: `${B}/busy.bin?half`, filename: 'half.bin' }, false);
  d = await dialog({ url: `${B}/busy.bin?half` });
  await until(() => js(d, `!document.getElementById('dup').hidden`));
  await js(d, `document.getElementById('dup-go').click()`).catch(() => {});
  r = await wait(half);
  check('"Continue that one" continues it', r.status === 'completed' && (await ui({ cmd: 'list' })).downloads.filter(x => x.url.endsWith('?half')).length === 1);
  await front(web);
  await js(web, `document.getElementById('a').click()`);
  d = await target('dialog.html');
  check('dialog turned off: still shown for a file already in the list', await until(() => js(d, `!document.getElementById('dup').hidden`)));
  await close(d);
  await ui({ cmd: 'openBatch' });
  const bs = await target('batch.html');
  await front(m);
  await js(bs, `(()=>{const e=document.getElementById('text'); e.value='${B}/q/[1-2] ${B}/q/one'; e.dispatchEvent(new Event('input'));})()`);
  check('batch: known links are skipped', await until(() => js(bs, `document.getElementById('count').textContent === '3 links · 1 skipped'`)), await js(bs, `document.getElementById('count').textContent`));
  await close(bs);

  // ---- speed by the hour
  const hhmm = ms => { const t = new Date(Date.now() + ms); return `${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}`; };
  id = await add({ url: `${B}/slow.bin`, filename: 'slow.bin', connections: 1 }, false);
  await set({ speedLimitKB: 0, speedSched: true, speedFrom: hhmm(-3600e3), speedTo: hhmm(3600e3), speedSchedKB: 500 });
  check('manager shows the limit', await until(() => js(m, `/Speed limit:\\s*500/.test(document.getElementById('statusbar').innerText)`)));
  const alarm = await js(m, `chrome.alarms.get('speed')`);
  check('alarm for the change', !!alarm && Math.abs(alarm.scheduledTime - Date.now() - 3600e3) < 61000);
  await ui({ cmd: 'resume', id });
  await wait(id, x => x.downloaded > 0);
  const from = Date.now(), had = (await rec(id)).downloaded;
  await sleep(2500);
  await front(m);
  const rate = ((await rec(id)).downloaded - had) / (Date.now() - from);
  check('limit kept', rate > 300 && rate < 700, `${rate.toFixed(0)} KB/s`);
  const t0 = Date.now();
  await set({ speedFrom: hhmm(-7200e3), speedTo: hhmm(-3600e3) }); // as if the hours were over
  r = await wait(id);
  check('other hours: no limit, also for a running download', r.status === 'completed' && Date.now() - t0 < 2500, `${Date.now() - t0} ms`);
  await set({ speedSched: false });
  check('turned off: no alarm', await until(async () => !(await js(m, `chrome.alarms.get('speed').then(a => a || null)`))));

  // ---- everything finished
  await js(m, `window.ends = [], chrome.runtime.onMessage.addListener(x => { if (x.type === 'alldone') ends.push([x.done, x.failed]); }), 1`);
  await set({ notifyAll: true, soundAll: true, notify: true });
  const some = [];
  for (const x of ['x1', 'x2', 'x3']) some.push(await add({ url: `${B}/q/${x}` }));
  some.push(await add({ url: `${B}/gone.bin?2`, filename: 'z' }));
  for (const x of some) await wait(x);
  await sleep(500);
  check('one message for all of them', JSON.stringify(await js(m, 'ends')) === '[[3,1]]', JSON.stringify(await js(m, 'ends')));
  const notes = await js(m, `chrome.notifications.getAll()`);
  check('one notification, none per file', !!notes['all-done'] && !Object.keys(notes).some(k => k.startsWith('done-')), Object.keys(notes).join());
  check('sound plays', (await ui({ cmd: 'chime' })).state === 'running');
  await set({ notifyAll: false, soundAll: false, notify: false });

  // ---- new version
  const own = (await ui({ cmd: 'getUpdate' })).current;
  check('daily check planned', (await js(m, `chrome.alarms.get('update')`))?.periodInMinutes === 1440);
  await set({ updateUrl: `${B}/release` });
  let u = await ui({ cmd: 'checkUpdate' });
  check('new version found', u.available && u.version === '9.8.7' && u.current === own);
  check('nothing personal is sent', !/cookie|referer|authorization/i.test(hits.ua));
  check('manager says so', await until(() => js(m, `!document.getElementById('update').hidden && document.getElementById('update-text').textContent.includes('9.8.7')`)));
  await js(m, `document.getElementById('update-hide').click()`);
  check('"Not now" hides it', await js(m, `document.getElementById('update').hidden`));
  release = 'v' + own;
  check('same version: nothing to report', !(await ui({ cmd: 'checkUpdate' })).available);
  release = '<img src=x>';
  check('strange answer refused', /could not be read/.test((await ui({ cmd: 'checkUpdate' })).error));
  await set({ checkUpdates: false });
  check('turned off: no check planned', await until(async () => !(await js(m, `chrome.alarms.get('update').then(a => a || null)`))));

  }
  const errs = h.logs.filter(l => !/Failed to load resource|attempt \d+ failed|mirror not used/.test(l));
  check('no errors in the pages', !errs.length, errs.slice(0, 5).join('\n'));
} catch (e) { console.log('ERROR', e.stack); failures++; }
h.kill(); server.close(); server.closeAllConnections();
console.log(failures ? `${failures} FAILED` : 'ALL PASSED');
process.exit(failures ? 1 : 0);
