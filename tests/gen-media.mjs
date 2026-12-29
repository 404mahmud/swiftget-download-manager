// Records short video-only and audio-only clips (fragmented MP4 and WebM) using Chrome's MediaRecorder.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { launch } from './harness.mjs';

const WORK = process.argv[2];
const server = http.createServer((req, res) => { res.setHeader('Content-Type', 'text/html'); res.end('<canvas id=c width=320 height=180></canvas>'); });
await new Promise(r => server.listen(0, '127.0.0.1', r));
const h = await launch(null, WORK, { loadExtension: false });
try {
  const s = await h.open(`http://127.0.0.1:${server.address().port}/`);
  const support = await h.evalIn(s, `[ 'video/mp4;codecs=avc1.42E01E', 'video/mp4;codecs=avc1', 'audio/mp4;codecs=mp4a.40.2', 'audio/mp4;codecs=opus', 'video/mp4' ].map(t => t + '=' + MediaRecorder.isTypeSupported(t)).join(' ')`);
  console.log(support);
  const rec = async (kind, mime) => h.evalIn(s, `(async () => {
    let stream;
    if ('${kind}' === 'video') {
      const c = document.getElementById('c'), g = c.getContext('2d'); let f = 0;
      setInterval(() => { g.fillStyle = 'hsl(' + (f*7%360) + ',80%,50%)'; g.fillRect(0,0,320,180); g.fillStyle='#fff'; g.font='40px sans-serif'; g.fillText('frame ' + f++, 40, 100); }, 33);
      stream = c.captureStream(30);
    } else {
      const ac = new AudioContext(); const o = ac.createOscillator(); const d = ac.createMediaStreamDestination();
      o.frequency.value = 440; o.connect(d); o.start(); stream = d.stream;
    }
    const r = new MediaRecorder(stream, { mimeType: '${mime}', videoKeyFrameIntervalDuration: 1000 });
    const parts = [];
    r.ondataavailable = e => parts.push(e.data);
    if ('${kind}' === 'audio') await new Promise(x => setTimeout(x, 500)); // let the tone start
    r.start(500);
    await new Promise(x => setTimeout(x, 4200));
    r.stop();
    await new Promise(x => r.onstop = x);
    const b = new Uint8Array(await new Blob(parts).arrayBuffer());
    let bin = ''; for (let i = 0; i < b.length; i += 0x8000) bin += String.fromCharCode(...b.subarray(i, i + 0x8000));
    return btoa(bin);
  })()`);
  const vmime = (await h.evalIn(s, `MediaRecorder.isTypeSupported('video/mp4;codecs=avc1.42E01E')`)) ? 'video/mp4;codecs=avc1.42E01E' : 'video/mp4';
  const amime = (await h.evalIn(s, `MediaRecorder.isTypeSupported('audio/mp4;codecs=mp4a.40.2')`)) ? 'audio/mp4;codecs=mp4a.40.2' : 'audio/mp4;codecs=opus';
  // A busy machine can deliver a clip that is too short; the live tests need 3.6 s of each.
  const mp4 = await import('../lib/mp4.js');
  const seconds = b => {
    const init = mp4.cleanInit(b), end = Math.max(...Object.values(mp4.timeSpans(b, null, mp4.defaultDurations(init))).map(t => t.end));
    return end / Object.values(mp4.trackTimescales(init))[0];
  };
  for (const [kind, mime] of [['video', vmime], ['audio', amime]]) {
    let clip, len;
    for (let i = 0; i < 4; i++) {
      clip = new Uint8Array(Buffer.from(await rec(kind, mime), 'base64'));
      len = seconds(clip);
      if (len >= 3.9) break;
    }
    console.log(kind, len.toFixed(2), 's');
    if (len < 3.6) throw new Error(`${kind} clip too short`);
    fs.writeFileSync(path.join(WORK, `${kind}.mp4`), clip);
  }
  // The same for WebM. Short distances between key frames give several clusters.
  for (const [kind, mime] of [['video', 'video/webm;codecs=vp9'], ['audio', 'audio/webm;codecs=opus']]) {
    fs.writeFileSync(path.join(WORK, `${kind}.webm`), Buffer.from(await rec(kind, mime), 'base64'));
  }
  console.log('recorded', vmime, amime, fs.statSync(path.join(WORK, 'video.mp4')).size, fs.statSync(path.join(WORK, 'audio.mp4')).size);
} finally {
  if (h.logs.length) console.log(h.logs.join('\n'));
  h.kill();
  server.close();
}
