// Scheduler in real Chrome with real alarms. Part "alarm" waits for the clock (about
// 2 minutes); part "rest" does not. They are independent and can run at the same time.
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { launch, sleep } from './harness.mjs';

const [EXT, WORK, , PART = 'alarm'] = process.argv.slice(2);
const BIG = crypto.randomBytes(8 * 1024 * 1024 + 5), SMALL = crypto.randomBytes(300000);
let failures = 0, slow = 400;
const check = (n, ok, x = '') => { console.log(`${ok ? 'PASS' : 'FAIL'} ${n} ${x}`); if (!ok) failures++; };
const server = http.createServer(async (req, res) => {
  res.setMaxListeners(0);
  const body0 = req.url.startsWith('/big') ? BIG : SMALL;
  const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
  const s = m ? +m[1] : 0, e = m && m[2] ? +m[2] : body0.length - 1;
  res.writeHead(m ? 206 : 200, { 'Content-Type': 'application/zip', 'Accept-Ranges': 'bytes', 'Content-Length': e - s + 1, ...(m ? { 'Content-Range': `bytes ${s}-${e}/${body0.length}` } : {}) });
  const body = body0.subarray(s, e + 1);
  for (let o = 0; o < body.length && !res.destroyed; o += 8192) { res.write(body.subarray(o, o + 8192)); if (slow && body0 === BIG) await sleep(slow); }
  res.end();
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
const hhmm = t => { const d = new Date(t); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };
const MIN = 60000, floor = t => Math.floor(t / MIN) * MIN;

let h, mgr;
const ui = cmd => h.evalIn(mgr, `chrome.runtime.sendMessage(${JSON.stringify(cmd)})`);
const get = async id => (await ui({ cmd: 'get', id })).rec;
const add = async (name, start) => (await ui({ cmd: 'add', info: { url: `${base}/${name}`, filename: name, nameLocked: true }, start })).id;
async function until(fn, ms) { const end = Date.now() + ms; while (Date.now() < end) { const v = await fn(); if (v) return v; await sleep(300); } return null; }
const swTarget = async () => (await h.cdp('Target.getTargets')).targetInfos.find(t => t.type === 'service_worker' && t.url.includes(h.extId));
const set = settings => ui({ cmd: 'setSettings', settings });

try {
  h = await launch(EXT, WORK);
  mgr = await h.open(`chrome-extension://${h.extId}/manager.html`);
  await set({ showDialog: false, showProgress: false, showComplete: true, notify: false, connections: 2 });
  if (PART === 'alarm') {
  const big = await add('big.zip', false), small = await add('small.zip', false);
  const mine = await add('big-mine.zip', true);
  const pausedByMe = await add('big-paused.zip', true);
  await sleep(700); await ui({ cmd: 'pause', id: pausedByMe });
  check('"Download later" items wait in the queue', (await get(big)).status === 'queued' && (await get(small)).status === 'queued');

  let start = floor(Date.now()) + MIN;
  if (start - Date.now() < 8000) start += MIN;
  await set({ schedule: true, schedStart: hhmm(start), schedStopOn: true, schedStop: hhmm(start + MIN), schedDays: [0, 1, 2, 3, 4, 5, 6] });
  await sleep(500);
  const alarm = await h.evalIn(mgr, `chrome.alarms.get('scheduler')`);
  check('alarm set for the start time', alarm && Math.abs(alarm.scheduledTime - start) < 1000, alarm && new Date(alarm.scheduledTime).toLocaleTimeString());
  check('nothing starts early', (await get(big)).status === 'queued');
  const bar = await h.evalIn(mgr, `document.getElementById('statusbar').innerText`);
  check('manager shows the next start', /Scheduler: starts today/.test(bar.replace(/\s+/g, ' ')), bar.replace(/\s+/g, ' '));

  // The user-started download keeps the worker busy; finish it, then stop the worker so only the alarm can wake it.
  await h.cdp('Target.closeTarget', { targetId: (await swTarget()).targetId });
  await sleep(start - Date.now() - 1500 > 0 ? start - Date.now() - 1500 : 0);
  const began = await until(async () => { const r = await get(big); return r.status === 'downloading' && r; }, 40000);
  check('queue starts by itself at the set time', !!began && Date.now() >= start, began && `${Math.round((Date.now() - start) / 1000)} s after ${hhmm(start)}`);
  const s = await until(async () => { const r = await get(small); return r.status === 'completed' && r; }, 15000);
  check('scheduled download completes', !!s && Buffer.compare(fs.readFileSync(s.localPath), SMALL) === 0);
  await sleep(800);
  check('no completion pop-up for scheduled downloads', !(await h.cdp('Target.getTargets')).targetInfos.some(t => t.url.includes('progress.html')));
  check('download paused by hand is left alone', (await get(pausedByMe)).status === 'paused');
  const late = await add('small-late.zip', false);
  await sleep(1500);
  check('item queued mid-run waits for the next start', (await get(late)).status === 'queued');

  const stopped = await until(async () => { const r = await get(big); return r.status === 'queued' && r; }, start + MIN - Date.now() + 40000);
  check('stops at the stop time, progress kept', stopped && Date.now() >= start + MIN && stopped.downloaded > 0 && stopped.downloaded < BIG.length, stopped && `${stopped.downloaded} of ${BIG.length}`);
  const m = await get(mine);
  check('download started by hand keeps running', m.status === 'downloading', m.status);
  } else {
  slow = 100;
  const big = await add('big.zip', true);
  await until(async () => (await get(big)).downloaded > 3e5, 15000);
  await ui({ cmd: 'queue', id: big });
  const q = await get(big);
  check('"Move to queue" stops a running download, progress kept', q.status === 'queued' && q.downloaded > 0, `${q.status} ${q.downloaded}`);

  // Chrome was closed at the start time: it catches up when opened inside the window.
  await set({ schedule: true, schedStopOn: true, schedStart: hhmm(Date.now() + 60 * MIN), schedStop: hhmm(Date.now() + 120 * MIN) });
  await sleep(2500);
  h.kill(); await h.exited; await sleep(1500);
  slow = 0;
  h = await launch(EXT, WORK, { keep: true });
  mgr = await h.open(`chrome-extension://${h.extId}/manager.html`);
  check('outside the window nothing starts on launch', (await get(big)).status === 'queued');
  await set({ schedStart: hhmm(Date.now() - 5 * MIN), schedStop: hhmm(Date.now() + 60 * MIN) });
  const done = await until(async () => { const r = await get(big); return ['completed', 'error'].includes(r.status) && r; }, 20000);
  check('missed start is caught up; resumed file is identical', done && done.status === 'completed' && Buffer.compare(fs.readFileSync(done.localPath), BIG) === 0, done && done.error || '');

  // Crash during a scheduled run: carries on without anyone pressing Resume.
  slow = 100;
  const c = await add('big-crash.zip', false);
  await set({ schedStart: hhmm(Date.now() - 6 * MIN) });
  await until(async () => (await get(c)).downloaded > 1e6, 15000);
  await sleep(1800);
  h.kill(); await h.exited; await sleep(1500);
  slow = 0;
  h = await launch(EXT, WORK, { keep: true });
  mgr = await h.open(`chrome-extension://${h.extId}/manager.html`);
  const rec = await until(async () => { const r = await get(c); return ['completed', 'error'].includes(r.status) && r; }, 20000);
  check('after a crash the scheduled download continues by itself', rec && rec.status === 'completed' && Buffer.compare(fs.readFileSync(rec.localPath), BIG) === 0, rec && rec.error || '');

  // Keep-awake follows scheduled activity.
  slow = 100;
  const sw = await h.attach((await swTarget()).targetId);
  // Patch the methods on Chrome's own object and hold on to it; replacing chrome.power itself does not last.
  await h.evalIn(sw, `(() => { globalThis.pw = []; const p = globalThis.pwObj = chrome.power;
    p.requestKeepAwake = l => pw.push(l); p.releaseKeepAwake = () => pw.push('release'); return true; })()`);
  const k = await add('big-awake.zip', false);
  await set({ schedule: false }); await sleep(300);
  await set({ schedule: true });
  check('switching off and on starts the queue again', !!(await until(async () => (await get(k)).status === 'downloading', 10000)));
  slow = 0;
  await until(async () => (await get(k)).status === 'completed', 20000); await sleep(500);
  const pw = await h.evalIn(sw, 'pw');
  check('computer kept awake only while scheduled downloads run', pw.join() === 'system,release', pw.join() + ' ' + (await ui({ cmd: 'list' })).downloads.map(r => `${r.filename}:${r.status}:${r.scheduled}`).join(' '));

  await set({ schedule: false }); await sleep(400);
  check('turning it off removes the alarm', !(await h.evalIn(mgr, `chrome.alarms.get('scheduler')`)));

  // Options page.
  const op = await h.open(`chrome-extension://${h.extId}/options.html#scheduler`);
  await h.cdp('Emulation.setDeviceMetricsOverride', { width: 820, height: 620, deviceScaleFactor: 1, mobile: false }, op);
  await h.evalIn(op, `(async () => { const q = k => document.querySelector('[data-k=' + k + ']');
    q('schedStart').focus(); q('schedStart').value = '01:15'; q('schedStart').blur(); await new Promise(r => setTimeout(r, 400));
    document.querySelector('#sched-days input').click(); await new Promise(r => setTimeout(r, 400));
    if (!q('schedule').checked) q('schedule').click(); await new Promise(r => setTimeout(r, 400)); return true; })()`);
  const st = (await ui({ cmd: 'getSettings' })).settings;
  check('options page saves time, days and switch', st.schedule && st.schedStart === '01:15' && st.schedDays.length === 6 && !st.schedDays.includes(1), JSON.stringify([st.schedule, st.schedStart, st.schedDays]));
  const text = await h.evalIn(op, `document.getElementById('sched-state').textContent`);
  check('options page shows what happens next', /^Scheduler: (starts|running)/.test(text), text);
  await h.evalIn(op, `document.getElementById('scheduler').scrollIntoView(), true`); await sleep(400);
  fs.writeFileSync(path.join(WORK, 'shot-options.png'), Buffer.from((await h.cdp('Page.captureScreenshot', { format: 'png' }, op)).data, 'base64'));
  await h.cdp('Page.bringToFront', {}, mgr);
  await h.cdp('Emulation.setDeviceMetricsOverride', { width: 1000, height: 480, deviceScaleFactor: 1, mobile: false }, mgr); await sleep(400);
  fs.writeFileSync(path.join(WORK, 'shot-manager.png'), Buffer.from((await h.cdp('Page.captureScreenshot', { format: 'png' }, mgr)).data, 'base64'));
  }
} catch (e) { console.log('ERROR', e.stack); failures++; } finally {
  const noisy = h ? h.logs.filter(l => /EXCEPTION|Uncaught|TypeError|ReferenceError|Scheduler/i.test(l)) : [];
  if (noisy.length) console.log('--- console ---\n' + noisy.join('\n'));
  if (h) h.kill();
  console.log(failures ? `${failures} FAILED` : 'ALL PASSED');
  process.exit(failures ? 1 : 0);
}
