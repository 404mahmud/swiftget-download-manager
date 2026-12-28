// DASH / HLS-with-separate-audio joining, DRM refusal and direct-to-folder saving, in real Chrome.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { launch, sleep } from './harness.mjs';

const [EXT, WORK, MEDIA] = process.argv.slice(2);
const mp4 = await import(pathToFileURL(EXT + '/lib/mp4.js').href);

// ---------- split recorded media into init + fragments with timing
function track(file) {
  const u8 = new Uint8Array(fs.readFileSync(path.join(MEDIA, file)));
  const boxes = mp4.readBoxes(u8);
  const ftyp = boxes.find(b => b.type === 'ftyp'), moov = boxes.find(b => b.type === 'moov');
  const init = Buffer.concat([u8.subarray(ftyp.start, ftyp.end), u8.subarray(moov.start, moov.end)]);
  // timescale from mdhd
  const mdhdAt = Buffer.from(u8).indexOf('mdhd');
  const dv = new DataView(u8.buffer);
  const v = u8[mdhdAt + 4];
  const timescale = dv.getUint32(mdhdAt + 4 + 4 + (v === 1 ? 16 : 8));
  const frags = [];
  for (let i = 0; i < boxes.length; i++) {
    if (boxes[i].type !== 'moof') continue;
    const moof = boxes[i], mdat = boxes[i + 1];
    const buf = Buffer.from(u8.subarray(moof.start, mdat.end));
    const t = buf.indexOf('tfdt');
    const tv = buf[t + 4];
    const time = tv === 1 ? Number(buf.readBigUInt64BE(t + 8)) : buf.readUInt32BE(t + 8);
    frags.push({ buf, time });
  }
  frags.forEach((f, i) => { f.dur = i + 1 < frags.length ? frags[i + 1].time - f.time : (frags[1] ? frags[1].time - frags[0].time : timescale); });
  return { init, frags, timescale };
}
const V = track('video.mp4');
const A = track('audio.mp4');
const totalSec = Math.max(...[V, A].map(t => (t.frags.at(-1).time + t.frags.at(-1).dur) / t.timescale));

// SegmentBase layout: init + sidx + fragments in one file.
function withSidx(t) {
  const n = t.frags.length;
  const sidx = Buffer.alloc(12 + 20 + 12 * n);
  sidx.writeUInt32BE(sidx.length, 0); sidx.write('sidx', 4);
  sidx.writeUInt32BE(0, 8); sidx.writeUInt32BE(1, 12); sidx.writeUInt32BE(t.timescale, 16);
  sidx.writeUInt32BE(t.frags[0].time, 20); sidx.writeUInt32BE(0, 24); sidx.writeUInt16BE(0, 28); sidx.writeUInt16BE(n, 30);
  t.frags.forEach((f, i) => { const o = 32 + i * 12; sidx.writeUInt32BE(f.buf.length, o); sidx.writeUInt32BE(f.dur, o + 4); sidx.writeUInt32BE(0x90000000, o + 8); });
  const file = Buffer.concat([t.init, sidx, ...t.frags.map(f => f.buf)]);
  return { file, initRange: `0-${t.init.length - 1}`, indexRange: `${t.init.length}-${t.init.length + sidx.length - 1}` };
}
const VB = withSidx(V), AB = withSidx(A);

const mpdHead = `<?xml version="1.0"?><MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT${totalSec.toFixed(2)}S" profiles="urn:mpeg:dash:profile:isoff-on-demand:2011"><Period>`;
const timeline = t => `<SegmentTimeline>${t.frags.map(f => `<S t="${f.time}" d="${f.dur}"/>`).join('')}</SegmentTimeline>`;
const MPD = {
  tmpl: mpdHead +
    `<AdaptationSet contentType="video" mimeType="video/mp4"><SegmentTemplate timescale="${V.timescale}" initialization="$RepresentationID$/init.mp4" media="$RepresentationID$/seg-$Number%03d$.m4s" startNumber="1">${timeline(V)}</SegmentTemplate>` +
    `<Representation id="v1" bandwidth="900000" width="320" height="180" codecs="avc1.42E01E"/></AdaptationSet>` +
    `<AdaptationSet contentType="audio" mimeType="audio/mp4" lang="en"><SegmentTemplate timescale="${A.timescale}" initialization="$RepresentationID$/init.mp4" media="$RepresentationID$/seg-$Number%03d$.m4s">${timeline(A)}</SegmentTemplate>` +
    `<Representation id="a1" bandwidth="128000" codecs="mp4a.40.2"/></AdaptationSet></Period></MPD>`,
  list: mpdHead +
    `<AdaptationSet mimeType="video/mp4"><Representation id="v1" bandwidth="900000" width="320" height="180" codecs="avc1.42E01E"><BaseURL>v1/</BaseURL><SegmentList timescale="1000" duration="500"><Initialization sourceURL="init.mp4"/>${V.frags.map((_, i) => `<SegmentURL media="seg-${String(i + 1).padStart(3, '0')}.m4s"/>`).join('')}</SegmentList></Representation></AdaptationSet>` +
    `<AdaptationSet mimeType="audio/mp4"><Representation id="a1" bandwidth="128000" codecs="mp4a.40.2"><BaseURL>a1/</BaseURL><SegmentList timescale="1000" duration="500"><Initialization sourceURL="init.mp4"/>${A.frags.map((_, i) => `<SegmentURL media="seg-${String(i + 1).padStart(3, '0')}.m4s"/>`).join('')}</SegmentList></Representation></AdaptationSet></Period></MPD>`,
  base: mpdHead +
    `<AdaptationSet mimeType="video/mp4"><Representation id="v1" bandwidth="900000" width="320" height="180" codecs="avc1.42E01E"><BaseURL>video-full.mp4</BaseURL><SegmentBase indexRange="${VB.indexRange}"><Initialization range="${VB.initRange}"/></SegmentBase></Representation></AdaptationSet>` +
    `<AdaptationSet mimeType="audio/mp4"><Representation id="a1" bandwidth="128000" codecs="mp4a.40.2"><BaseURL>audio-full.mp4</BaseURL><SegmentBase indexRange="${AB.indexRange}"><Initialization range="${AB.initRange}"/></SegmentBase></Representation></AdaptationSet></Period></MPD>`,
  drm: mpdHead + `<AdaptationSet mimeType="video/mp4"><ContentProtection schemeIdUri="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed"/><Representation id="v1" bandwidth="1" codecs="avc1"><BaseURL>video-full.mp4</BaseURL></Representation></AdaptationSet></Period></MPD>`
};
const hlsMedia = (t, dir) => `#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:2\n#EXT-X-MAP:URI="${dir}/init.mp4"\n` +
  t.frags.map((f, i) => `#EXTINF:${(f.dur / t.timescale).toFixed(3)},\n${dir}/seg-${String(i + 1).padStart(3, '0')}.m4s\n`).join('') + '#EXT-X-ENDLIST\n';
const HLS_MASTER = '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",LANGUAGE="en",DEFAULT=YES,URI="audio.m3u8"\n' +
  '#EXT-X-STREAM-INF:BANDWIDTH=1000000,RESOLUTION=320x180,CODECS="avc1.42E01E,mp4a.40.2",AUDIO="aud"\nvideo.m3u8\n';

// Large file for direct-mode pause/resume.
const BIG = crypto.randomBytes(5 * 1024 * 1024 + 4321);

function sendRange(req, res, buf, type) {
  const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
  let s = 0, e = buf.length - 1, st = 200;
  const h = { 'Content-Type': type, 'Accept-Ranges': 'bytes' };
  if (m) { s = +m[1]; e = m[2] ? Math.min(+m[2], buf.length - 1) : e; st = 206; h['Content-Range'] = `bytes ${s}-${e}/${buf.length}`; }
  h['Content-Length'] = e - s + 1;
  res.writeHead(st, h);
  return buf.subarray(s, e + 1);
}

const outputs = {};
const server = http.createServer(async (req, res) => {
  const p = new URL(req.url, 'http://x').pathname;
  let m;
  if ((m = /^\/dash\/(\w+)\.mpd$/.exec(p))) { res.setHeader('Content-Type', 'application/dash+xml'); return res.end(MPD[m[1]]); }
  if ((m = /^\/(?:dash|hls)\/(v1|a1|vid|aud)\/init\.mp4$/.exec(p))) return res.end(/^(v1|vid)$/.test(m[1]) ? V.init : A.init);
  if ((m = /^\/(?:dash|hls)\/(v1|a1|vid|aud)\/seg-(\d+)\.m4s$/.exec(p))) {
    const t = /^(v1|vid)$/.test(m[1]) ? V : A;
    const f = t.frags[+m[2] - 1];
    if (!f) { res.writeHead(404); return res.end(); }
    return setTimeout(() => res.end(f.buf), 10 * (+m[2] % 3));
  }
  if (p === '/dash/video-full.mp4') return res.end(sendRange(req, res, VB.file, 'video/mp4'));
  if (p === '/dash/audio-full.mp4') return res.end(sendRange(req, res, AB.file, 'audio/mp4'));
  // One picture playlist listed twice; the Dolby entry (first, higher bandwidth) has no working audio.
  if (p === '/hls/dolby.m3u8') return res.end('#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="d",NAME="E",DEFAULT=YES,URI="missing.m3u8"\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="E",DEFAULT=YES,URI="audio.m3u8"\n' +
    '#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=320x180,CODECS="avc1.42E01E,ec-3",AUDIO="d"\nvideo.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=1000000,RESOLUTION=320x180,CODECS="avc1.42E01E,mp4a.40.2",AUDIO="aud"\nvideo.m3u8\n');
  // Same stream with its clock starting at 10 s, as real services do.
  if (p === '/hls10/master.m3u8') return res.end(HLS_MASTER);
  if (p === '/hls10/video.m3u8') return res.end(hlsMedia(V, 'vid'));
  if (p === '/hls10/audio.m3u8') return res.end(hlsMedia(A, 'aud'));
  if ((m = /^\/hls10\/(vid|aud)\/init\.mp4$/.exec(p))) return res.end(m[1] === 'vid' ? V.init : A.init);
  if ((m = /^\/hls10\/(vid|aud)\/seg-(\d+)\.m4s$/.exec(p))) {
    const t = m[1] === 'vid' ? V : A, b = Buffer.from(t.frags[+m[2] - 1].buf), at = b.indexOf('tfdt');
    if (b[at + 4] === 1) b.writeBigUInt64BE(b.readBigUInt64BE(at + 8) + BigInt(10 * t.timescale), at + 8);
    else b.writeUInt32BE(b.readUInt32BE(at + 8) + 10 * t.timescale, at + 8);
    return res.end(b);
  }
  if (p === '/hls/master.m3u8') return res.end(HLS_MASTER);
  if (p === '/hls/video.m3u8') return res.end(hlsMedia(V, 'vid'));
  if (p === '/hls/audio.m3u8') return res.end(hlsMedia(A, 'aud'));
  if (p === '/big.bin') {
    const body = sendRange(req, res, BIG, 'application/octet-stream');
    for (let o = 0; o < body.length; o += 128 * 1024) {
      if (res.destroyed) return;
      res.write(body.subarray(o, o + 128 * 1024));
      await sleep(80);
    }
    return res.end();
  }
  if ((m = /^\/out\/(.+)$/.exec(p))) { const b = outputs[m[1]]; if (!b) { res.writeHead(404); return res.end(); } return res.end(sendRange(req, res, b, 'video/mp4')); }
  if (p === '/player.html') { res.setHeader('Content-Type', 'text/html'); return res.end('<video width=640 height=360></video><script>fetch("/dash/tmpl.mpd").then(r=>r.text()).then(()=>fetch("/dash/v1/seg-001.m4s"))</script>'); }
  if (p === '/play.html') { res.setHeader('Content-Type', 'text/html'); return res.end('<video id=v muted autoplay playsinline></video>'); }
  if (p === '/orig/video.mp4') return res.end(sendRange(req, res, fs.readFileSync(path.join(MEDIA, 'video.mp4')), 'video/mp4'));
  res.writeHead(404); res.end();
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

let failures = 0;
const check = (name, ok, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${extra}`); if (!ok) failures++; };

const h = await launch(EXT, WORK);
try {
  const mgr = await h.open(`chrome-extension://${h.extId}/manager.html`);
  const ui = cmd => h.evalIn(mgr, `chrome.runtime.sendMessage(${JSON.stringify(cmd)})`);
  await ui({ cmd: 'setSettings', settings: { showDialog: false, showProgress: false, showComplete: false, notify: false } });
  const play = await h.open(`${base}/play.html`);

  async function waitDone(id) {
    let r;
    for (let i = 0; i < 60; i++) {
      await sleep(500);
      r = (await ui({ cmd: 'get', id })).rec;
      if (r.status === 'completed' || r.status === 'error') break;
    }
    return r;
  }
  async function playback(name) {
    return h.evalIn(play, `(async () => {
      const v = document.getElementById('v');
      v.src = '${base}/out/${name}?' + Math.random();
      await new Promise(r => { v.onloadedmetadata = r; v.onerror = r; setTimeout(r, 5000); });
      if (v.error) return { error: v.error.message || v.error.code };
      await v.play().catch(() => {});
      await new Promise(r => setTimeout(r, 2500));
      return { w: v.videoWidth, dur: v.duration, t: v.currentTime, audio: v.webkitAudioDecodedByteCount, video: v.webkitVideoDecodedByteCount };
    })()`);
  }
  function inspect(buf) {
    const u8 = new Uint8Array(buf);
    const i = mp4.inspectInit(u8);
    const top = mp4.readBoxes(u8);
    return { traks: i.traks.map(t => t.handler).join('+'), moofs: top.filter(b => b.type === 'moof').length };
  }

  // Control: the video-only original really has no audio.
  outputs['orig.mp4'] = fs.readFileSync(path.join(MEDIA, 'video.mp4'));
  const ctrl = await playback('orig.mp4');
  check('control: original video has no audio', ctrl.audio === 0 && ctrl.w > 0, JSON.stringify(ctrl));

  const cases = [
    ['DASH SegmentTemplate+Timeline', { url: base + '/dash/tmpl.mpd', type: 'dash', filename: 'tmpl.mp4' }],
    ['DASH SegmentList', { url: base + '/dash/list.mpd', type: 'dash', filename: 'list.mp4' }],
    ['DASH SegmentBase (sidx)', { url: base + '/dash/base.mpd', type: 'dash', filename: 'base.mp4' }],
    ['HLS fMP4 + separate audio', { url: base + '/hls/master.m3u8', type: 'hls', filename: 'hls.ts' }],
    ['HLS prefers AAC over Dolby', { url: base + '/hls/dolby.m3u8', type: 'hls', filename: 'dolby1.ts' }],
    ['HLS same video, two sounds', { url: base + '/hls/dolby.m3u8', type: 'hls', filename: 'dolby2.ts', variantUrl: base + '/hls/video.m3u8' }],
    ['HLS starting at 10 s', { url: base + '/hls10/master.m3u8', type: 'hls', filename: 'hls10.ts' }]
  ];
  for (const [label, info] of cases) {
    const { id } = await ui({ cmd: 'add', info: { ...info, nameLocked: true }, start: true });
    const r = await waitDone(id);
    check(`${label}: completes`, r.status === 'completed', r.error || '');
    if (r.status !== 'completed') continue;
    const file = path.join(h.dl, 'Video', r.filename);
    check(`${label}: saved as .mp4`, r.filename.endsWith('.mp4') && fs.existsSync(file), r.filename);
    if (!fs.existsSync(file)) continue;
    const buf = fs.readFileSync(file);
    const ins = inspect(buf);
    check(`${label}: one file with video+audio tracks`, ins.traks === 'vide+soun' && ins.moofs === V.frags.length + A.frags.length, JSON.stringify(ins));
    outputs[r.filename] = buf;
    const pb = await playback(r.filename);
    check(`${label}: plays with picture AND sound`, pb.w === 320 && pb.audio > 0 && pb.video > 0 && pb.t > 1 && pb.dur < 6, JSON.stringify(pb));
  }

  // DASH: video only when "No audio" picked.
  {
    const { id } = await ui({ cmd: 'add', info: { url: base + '/dash/tmpl.mpd', type: 'dash', filename: 'noaudio.mp4', nameLocked: true, audioRep: 'none' }, start: true });
    const r = await waitDone(id);
    const buf = r.status === 'completed' ? fs.readFileSync(path.join(h.dl, 'Video', r.filename)) : null;
    check('DASH video-only choice', buf && inspect(buf).traks === 'vide', r.error || '');
  }

  // DRM refusal.
  {
    const pr = await ui({ cmd: 'probe', url: base + '/dash/drm.mpd', type: 'dash' });
    check('DRM manifest flagged by probe', pr.drm === true);
    const { id } = await ui({ cmd: 'add', info: { url: base + '/dash/drm.mpd', type: 'dash', filename: 'drm.mp4', nameLocked: true }, start: true });
    const r = await waitDone(id);
    check('DRM stream refused with clear message', r.status === 'error' && /DRM/.test(r.error), r.error);
  }

  // ---------------- grabber detects a DASH manifest + dialog shows quality/audio choices
  {
    const pg = await h.open(`${base}/player.html`);
    await sleep(2500);
    const media = await h.evalIn(mgr, `chrome.tabs.query({}).then(ts => ts.find(t => t.url.endsWith('/player.html'))).then(t => chrome.runtime.sendMessage({cmd:'getMedia', tabId: t.id}))`);
    const d = (media.items || []).find(i => i.kind === 'dash');
    check('grabber detects DASH with qualities', d && d.videos && d.videos.length === 1 && d.audios.length === 1 && /DASH/.test(d.label), d && d.label);
    check('segment files not listed as separate media', !(media.items || []).some(i => /m4s/.test(i.url)));
    await h.evalIn(mgr, `chrome.tabs.query({}).then(ts => ts.find(t => t.url.endsWith('/player.html'))).then(t => chrome.runtime.sendMessage({cmd:'downloadMedia', tabId: t.id, key: '${d && d.key}'}))`);
    await sleep(1500);
    const { targetInfos } = await h.cdp('Target.getTargets');
    const dlg = targetInfos.find(t => t.url.includes('dialog.html'));
    if (dlg) {
      const ds = await h.attach(dlg.targetId);
      await h.cdp('Emulation.setDeviceMetricsOverride', { width: 600, height: 500, deviceScaleFactor: 1, mobile: false }, ds);
      await sleep(800);
      const state = await h.evalIn(ds, `({ q: !document.getElementById('quality-row').hidden, a: !document.getElementById('audio-row').hidden, name: document.getElementById('filename').value, audio: [...document.getElementById('audio').options].map(o => o.text) })`);
      check('dialog offers quality + audio track', state.q && state.a && state.name.endsWith('.mp4'), JSON.stringify(state));
      const { data } = await h.cdp('Page.captureScreenshot', { format: 'png' }, ds);
      fs.writeFileSync(path.join(WORK, 'shot-dialog-dash.png'), Buffer.from(data, 'base64'));
    } else check('dialog opened', false);
  }

  // ---------------- direct-to-folder mode (an OPFS folder stands in for the picked folder)
  await h.evalIn(mgr, `(async () => {
    const root = await navigator.storage.getDirectory();
    const dir = await root.getDirectoryHandle('picked-folder', { create: true });
    const m = await import('/lib/idb.js');
    await m.setHandle('root', dir);
    return true;
  })()`);
  await ui({ cmd: 'setSettings', settings: { directSave: true, directFolder: 'picked-folder' } });
  const readDirect = rel => h.evalIn(mgr, `(async () => {
    let d = await (await navigator.storage.getDirectory()).getDirectoryHandle('picked-folder');
    const parts = ${JSON.stringify(rel)}.split('/'); const name = parts.pop();
    for (const p of parts) d = await d.getDirectoryHandle(p);
    const f = await (await d.getFileHandle(name)).getFile();
    const hash = await crypto.subtle.digest('SHA-256', await f.arrayBuffer());
    return { size: f.size, sha: [...new Uint8Array(hash)].map(b => b.toString(16).padStart(2, '0')).join('') };
  })()`);
  const listTemp = () => h.evalIn(mgr, `(async () => { const n = []; for await (const k of (await navigator.storage.getDirectory()).keys()) n.push(k); return n; })()`);

  {
    const { id } = await ui({ cmd: 'add', info: { url: base + '/big.bin', filename: 'direct.zip', nameLocked: true }, start: true });
    await sleep(700);
    await ui({ cmd: 'pause', id });
    const mid = (await ui({ cmd: 'get', id })).rec;
    check('direct: pause keeps a checkpoint', mid.checkpoint && mid.downloaded > 0 && mid.downloaded < BIG.length, `${mid.downloaded} bytes`);
    await ui({ cmd: 'resume', id });
    const r = await waitDone(id);
    check('direct: download completes', r.status === 'completed', r.error || '');
    check('direct: no Chrome download used (no second copy)', !r.chromeDownloadId && r.localPath === 'picked-folder/Compressed/direct.zip', r.localPath);
    const got = await readDirect('Compressed/direct.zip').catch(e => ({ error: e.message }));
    check('direct: file bytes identical', got.sha === crypto.createHash('sha256').update(BIG).digest('hex'), JSON.stringify(got));
    const temps = await listTemp();
    check('direct: nothing left in temporary storage', !temps.some(n => n.endsWith('.part')), temps.join(','));
    check('direct: not written to Chrome Downloads', !fs.existsSync(path.join(h.dl, 'Compressed', 'direct.zip')));

    // Same name again -> unique name, not overwrite.
    const { id: id2 } = await ui({ cmd: 'add', info: { url: base + '/big.bin', filename: 'direct.zip', nameLocked: true }, start: true });
    const r2 = await waitDone(id2);
    check('direct: duplicate name gets "(1)"', r2.status === 'completed' && r2.localPath.endsWith('direct (1).zip'), r2.localPath || r2.error);

    // Delete with "also delete file".
    await ui({ cmd: 'remove', id: id2, deleteFile: true });
    await sleep(600);
    const gone = await readDirect('Compressed/direct (1).zip').then(() => false, () => true);
    check('direct: delete removes the file from the folder', gone);
  }
  {
    const { id } = await ui({ cmd: 'add', info: { url: base + '/dash/tmpl.mpd', type: 'dash', filename: 'direct-dash.mp4', nameLocked: true }, start: true });
    const r = await waitDone(id);
    check('direct: DASH joined straight into folder', r.status === 'completed' && !r.chromeDownloadId, r.error || r.localPath);
    if (r.status === 'completed') {
      const bytes = await h.evalIn(mgr, `(async () => {
        const d = await (await (await navigator.storage.getDirectory()).getDirectoryHandle('picked-folder')).getDirectoryHandle('Video');
        const b = new Uint8Array(await (await (await d.getFileHandle('direct-dash.mp4')).getFile()).arrayBuffer());
        let s = ''; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
        return btoa(s);
      })()`);
      const buf = Buffer.from(bytes, 'base64');
      outputs['direct-dash.mp4'] = buf;
      const pb = await playback('direct-dash.mp4');
      check('direct: DASH result plays with picture and sound', pb.w === 320 && pb.audio > 0, JSON.stringify(pb));
    }
  }
} catch (e) {
  console.log('ERROR', e.stack || e.message);
  failures++;
} finally {
  const noisy = h.logs.filter(l => !/attempt \d+ failed/.test(l));
  if (noisy.length) console.log('--- console ---\n' + noisy.join('\n'));
  h.kill();
  server.close();
  console.log(failures ? `${failures} FAILED` : 'ALL PASSED');
  process.exit(failures ? 1 : 0);
}
