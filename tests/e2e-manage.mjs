// File check, new link for a download, batch, rules, site logins, backup and Bengali, in Chrome.
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { launch, sleep } from './harness.mjs';

const [EXT, WORK] = process.argv.slice(2);
const FILE = crypto.randomBytes(1500 * 1024), OTHER = crypto.randomBytes(1500 * 1024);
const sha = b => crypto.createHash('sha256').update(b).digest('hex');
const md5 = s => crypto.createHash('md5').update(s).digest('hex');
let token = 'a', slow = true;
const seen = { auth: [], basic: 0, conns: {} };

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x'), p = u.pathname;
  const send = async (buf, pace = 0) => {
    const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
    let s = 0, e = buf.length - 1;
    const h = { 'Content-Type': 'application/octet-stream', 'Accept-Ranges': 'bytes' };
    if (m) { s = +m[1]; e = m[2] ? Math.min(+m[2], e) : e; h['Content-Range'] = `bytes ${s}-${e}/${buf.length}`; }
    h['Content-Length'] = e - s + 1;
    res.writeHead(m ? 206 : 200, h);
    if (!pace) return res.end(buf.subarray(s, e + 1));
    for (let o = s; o <= e; o += 16384) { if (res.destroyed) return; res.write(buf.subarray(o, Math.min(o + 16384, e + 1))); await sleep(pace); }
    res.end();
  };
  if (p === '/page') { res.setHeader('Content-Type', 'text/html'); return res.end(`<a id=d href="/file.zip?token=${token}">download</a>`); }
  if (p === '/file.zip') {
    if (u.searchParams.get('token') !== token) { res.writeHead(403); return res.end('expired'); }
    return send(FILE, slow ? 120 : 0);
  }
  if (p === '/other.zip') return send(OTHER);
  if (p === '/short.zip') return send(OTHER.subarray(0, 900000));
  if (p.startsWith('/set/')) { seen.conns[p] = (seen.conns[p] || 0) + 1; return send(Buffer.from('file ' + p)); }
  if (p === '/basic/secret.zip') {
    const a = req.headers.authorization || '';
    seen.auth.push(a);
    if (a !== 'Basic ' + Buffer.from('anna:pä:ss').toString('base64')) { res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="files", charset="UTF-8"' }); return res.end('who?'); }
    return send(FILE);
  }
  if (p === '/digest/secret.zip') {
    const a = Object.fromEntries([...(req.headers.authorization || '').matchAll(/(\w+)=(?:"([^"]*)"|([^\s,]+))/g)].map(m => [m[1], m[2] ?? m[3]]));
    const want = a.nonce && md5([md5('anna:files:pä:ss'), a.nonce, a.nc, a.cnonce, a.qop, md5('GET:' + req.url)].join(':'));
    if (!want || want !== a.response) { res.writeHead(401, { 'WWW-Authenticate': 'Digest realm="files", qop="auth", nonce="abc123", algorithm=MD5' }); return res.end('who?'); }
    return send(FILE);
  }
  res.writeHead(404); res.end();
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const HOST = `127.0.0.1:${server.address().port}`, B = `http://${HOST}`;

let failures = 0;
const check = (n, ok, x = '') => { console.log(`${ok ? 'PASS' : 'FAIL'} ${n} ${x}`); if (!ok) failures++; };
const h = await launch(EXT, WORK);
try {
  const page = p => h.open(`chrome-extension://${h.extId}/${p}`);
  const m = await page('manager.html');
  const ui = msg => h.evalIn(m, `chrome.runtime.sendMessage(${JSON.stringify(msg)})`);
  const js = (s, code) => h.evalIn(s, code);
  const target = async name => { for (let i = 0; i < 30; i++) { const t = (await h.cdp('Target.getTargets')).targetInfos.find(x => x.url.includes(name)); if (t) { const s = await h.attach(t.targetId); await sleep(700); return s; } await sleep(200); } throw new Error('no ' + name); };
  const wait = async (id, ok = r => ['completed', 'error'].includes(r.status), n = 60) => { let r; for (let i = 0; i < n; i++) { r = (await ui({ cmd: 'get', id })).rec; if (r && ok(r)) break; await sleep(250); } return r; };
  const until = async (f, n = 40) => { for (let i = 0; i < n; i++) { const v = await f(); if (v) return v; await sleep(200); } return null; };
  const add = async info => (await ui({ cmd: 'add', info })).id;
  const disk = r => fs.readFileSync(r.localPath); // Chrome may have added a number to the name
  await ui({ cmd: 'setSettings', settings: { showDialog: false, showProgress: false, showComplete: false, notifications: false, retries: 1, connections: 4 } });

  // ---- file check
  let r = await wait(await add({ url: `${B}/other.zip`, checksum: `SHA256: ${sha(OTHER).toUpperCase()}` }));
  check('checksum given and right', r.status === 'completed' && r.check.ok === true, JSON.stringify(r.check));
  const good = r.id;
  r = await wait(await add({ url: `${B}/other.zip?2`, checksum: md5('x') }));
  check('checksum given and wrong: file kept, marked', r.status === 'completed' && r.check.ok === false && r.check.algo === 'MD5' && r.check.hex === md5(OTHER));
  check('list says so', await until(() => js(m, `document.body.innerText.includes('Checksum differs')`)));
  await ui({ cmd: 'setSettings', settings: { hashFiles: true } });
  r = await wait(await add({ url: `${B}/other.zip?3` }));
  check('SHA-256 of every download', r.check && r.check.ok === null && r.check.hex === sha(OTHER));
  await ui({ cmd: 'setSettings', settings: { hashFiles: false } });
  const click = async (id, label) => {
    await js(m, `(()=>{const row=document.querySelector('[data-id="${id}"]'); row.dispatchEvent(new MouseEvent('mousedown',{bubbles:true,button:0})); row.click(); row.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,clientX:50,clientY:50}));})()`);
    await sleep(150);
    await js(m, `[...document.querySelectorAll('.menu div, .ctx div, #ctx div')].find(e=>e.textContent===${JSON.stringify(label)}).click()`);
    await sleep(150);
  };
  await click(good, 'Check file…');
  await js(m, `(()=>{const e=document.getElementById('sum'); e.value='${sha(FILE)}'; e.dispatchEvent(new Event('input'));})()`);
  check('window: other checksum does not match', await until(() => js(m, `document.getElementById('sum-result').className==='err'`)));
  await js(m, `(()=>{const d=new DataTransfer(); d.items.add(new File([new Uint8Array([97,98,99])],'x')); const f=document.getElementById('sum-file'); f.files=d.files; f.dispatchEvent(new Event('change')); const e=document.getElementById('sum'); e.value='900150983cd24fb0d6963f7d28e17f72'; e.dispatchEvent(new Event('input'));})()`);
  check('window: chosen file checked (MD5)', await until(() => js(m, `document.getElementById('sum-result').className==='ok'`)));
  await js(m, `document.getElementById('modal').hidden = true`);

  // ---- new link
  const part = async () => { slow = true; const id = await add({ url: `${B}/file.zip?token=${token}`, pageUrl: `${B}/page` }); await wait(id, x => x.downloaded > 300000); await ui({ cmd: 'pause', id }); return wait(id, x => x.status === 'paused'); };
  r = await part();
  const before = r.downloaded;
  token = 'b'; slow = false;
  await ui({ cmd: 'resume', id: r.id });
  r = await wait(r.id);
  check('expired link: stops with an error', r.status === 'error', r.error);
  let a = await ui({ cmd: 'relink', id: r.id, url: `${B}/other.zip` });
  check('same size, other content: refused', a.differs === true, a.why);
  a = await ui({ cmd: 'relink', id: r.id, url: `${B}/short.zip` });
  check('other size: refused', a.differs === true, a.why);
  await click(r.id, 'Refresh link…');
  await js(m, `(()=>{document.getElementById('relink-url').value='${B}/file.zip?token=b'; [...document.querySelectorAll('#modal button')].find(b=>b.textContent==='Continue').click();})()`);
  r = await wait(r.id, x => x.status === 'completed');
  check('new link in the window: continues and is right', r.status === 'completed' && disk(r).equals(FILE) && before > 300000, `${before} bytes were kept`);
  r = await part();
  token = 'c'; slow = false;
  a = await ui({ cmd: 'relink', id: r.id, url: `${B}/other.zip`, restart: true });
  r = await wait(r.id);
  check('starting again with another file', a.ok && r.status === 'completed' && disk(r).equals(OTHER), JSON.stringify([a, r.status, r.error, r.filename, r.savePath, r.downloaded]));
  r = await part();
  token = 'd'; slow = false;
  await ui({ cmd: 'waitForLink', id: r.id });
  const tab = await target('/page');
  await js(tab, `document.getElementById('d').click()`);
  r = await wait(r.id);
  const all = (await ui({ cmd: 'list' })).downloads;
  check('new link taken from the page', r.status === 'completed' && r.url.includes('token=d') && disk(r).equals(FILE), `${r.status} ${r.error || ''}`);
  check('no second entry for it', all.filter(x => x.url.includes('token=d')).length === 1);

  // ---- batch
  await ui({ cmd: 'openBatch' });
  const bs = await target('batch.html');
  await js(bs, `(()=>{const e=document.getElementById('text'); e.value='${B}/set/p[08-11].txt\\nsee ${B}/set/one.txt, thanks'; e.dispatchEvent(new Event('input'));})()`);
  await sleep(500);
  check('batch: preview', (await js(bs, `document.getElementById('list').innerText.trim().split('\\n').length + '|' + document.getElementById('count').textContent`)) === '5|5 links');
  await js(bs, `document.getElementById('go').click()`).catch(() => {});
  const done = await until(async () => { const l = (await ui({ cmd: 'list' })).downloads.filter(x => x.url.includes('/set/')); return l.length === 5 && l.every(x => x.status === 'completed') && l; });
  check('batch: all downloaded', !!done && disk(done.find(x => x.url.includes('p08'))).toString() === 'file /set/p08.txt');

  // ---- rules
  const o = await page('options.html');
  await js(o, `(()=>{document.getElementById('add-rule').click(); const b=document.querySelectorAll('#rules [data-field]'); b[0].value='127.0.0.1'; b[1].value='Work/Reports'; b[2].value='2'; b[3].value='300'; b[3].dispatchEvent(new Event('change',{bubbles:true}));})()`);
  await until(async () => (await ui({ cmd: 'getSettings' })).settings.siteRules.length);
  const t0 = Date.now();
  r = await wait(await add({ url: `${B}/other.zip?rule` }), undefined, 80);
  const sec = (Date.now() - t0) / 1000;
  check('rule: folder and connections', r.savePath.startsWith('Work/Reports/') && disk(r).equals(OTHER) && r.connections === 2, r.savePath);
  check('rule: speed limit kept (300 KB/s)', sec > 3 && sec < 12, `${sec.toFixed(1)} s`);
  await ui({ cmd: 'openDialog', info: { url: `${B}/other.zip?dlg` } });
  let d = await target('dialog.html');
  await sleep(800);
  check('rule: shown in the dialog', (await js(d, `document.getElementById('connections').value + '|' + document.body.innerText.includes('Work/Reports')`)) === '2|true');
  await js(d, `window.close()`).catch(() => {});
  await js(o, `document.querySelector('#rules button').click()`);
  await sleep(300);
  check('rule removed', (await ui({ cmd: 'getSettings' })).settings.siteRules.length === 0);

  // ---- logins
  r = await wait(await add({ url: `${B}/basic/secret.zip` }));
  check('login missing: clear message, no password box', r.status === 'error' && /user name and password/.test(r.error), r.error);
  const locked = r.id;
  await sleep(500);
  // Once a login has worked, Chrome itself stays signed in to that server, so ask before SwiftGet used it.
  await ui({ cmd: 'setLogin', host: HOST, user: 'anna', password: 'pä:ss' });
  await js(tab, `fetch('/basic/secret.zip?web', { signal: AbortSignal.timeout(1500) }).catch(() => 0).then(() => 1)`);
  check('websites do not get the login from SwiftGet', seen.auth.length > 0 && !seen.auth.at(-1));
  await ui({ cmd: 'removeLogin', host: HOST });
  await ui({ cmd: 'openDialog', info: { url: `${B}/basic/secret.zip?x` } });
  d = await target('dialog.html');
  check('dialog asks for the login', await until(() => js(d, `!document.getElementById('login').hidden`)));
  await js(d, `(()=>{document.getElementById('user').value='anna'; document.getElementById('password').value='pä:ss'; document.getElementById('remember').checked=true; document.getElementById('sign-in').click();})()`);
  check('dialog: size known after signing in', await until(() => js(d, `document.getElementById('login').hidden && /1\\.\\d+ MB/.test(document.getElementById('size').textContent)`)));
  await js(d, `window.close()`).catch(() => {});
  await ui({ cmd: 'resume', id: locked });
  r = await wait(locked);
  check('Basic login', r.status === 'completed' && disk(r).equals(FILE), r.error || '');
  r = await wait(await add({ url: `${B}/digest/secret.zip` }));
  check('Digest login', r.status === 'completed' && disk(r).equals(FILE), r.error || '');
  const stored = JSON.stringify(await js(m, `chrome.storage.local.get(null)`)), listed = JSON.stringify(await ui({ cmd: 'listLogins' }));
  const backup = JSON.stringify((await ui({ cmd: 'export' })).backup);
  check('password nowhere in plain text', ![stored, listed, backup].some(x => x.includes('pä:ss')) && listed.includes('anna') && !backup.includes('anna'));
  await ui({ cmd: 'removeLogin', host: JSON.parse(listed).logins[0].host });
  check('login removed', (await ui({ cmd: 'listLogins' })).logins.length === 0);

  // ---- backup
  await ui({ cmd: 'setSettings', settings: { connections: 7, siteRules: [{ site: 'a.example', folder: 'X' }] } });
  const paused = await add({ url: `${B}/set/later.txt`, description: 'hello' });
  await wait(paused);
  const file = JSON.stringify((await ui({ cmd: 'export' })).backup), count = (await ui({ cmd: 'list' })).downloads.length;
  const half = JSON.parse(file); half.downloads[0].status = 'downloading'; half.downloads[1].url = 'javascript:alert(1)';
  half.downloads[2] = { ...half.downloads[2], filename: '../../evil.txt', folder: '../..', stream: { url: 'file:///c:/x' } };
  await ui({ cmd: 'remove', id: (await ui({ cmd: 'list' })).downloads.map(x => x.id) });
  await ui({ cmd: 'setSettings', settings: { connections: 1, siteRules: [] } });
  a = await ui({ cmd: 'import', text: JSON.stringify(half) });
  const now = await ui({ cmd: 'list' });
  check('import: list and options are back', a.added === count - 1 && now.settings.connections === 7 && now.settings.siteRules[0].site === 'a.example', JSON.stringify(a));
  check('import: unfinished ones paused', now.downloads.some(x => x.status === 'paused') && now.downloads.every(x => ['paused', 'completed'].includes(x.status)));
  check('import: unsafe entries made harmless', now.downloads.every(x => /^http/.test(x.url) && !x.savePath.split('/').some(d => /^\.+$/.test(d))), now.downloads.map(x => x.savePath).filter(x => x.includes('..')).join());
  check('import twice adds nothing', (await ui({ cmd: 'import', text: JSON.stringify(half) })).added === 0);
  check('other files refused', /not a SwiftGet backup/.test((await ui({ cmd: 'import', text: '{"a":1}' })).error));

  // ---- Bengali
  await ui({ cmd: 'setSettings', settings: { language: 'bn' } });
  await sleep(1500);
  check('manager in Bengali', /সব ডাউনলোড/.test(await js(m, `document.body.innerText`)));
  for (const p of ['options.html', 'popup.html', 'batch.html', 'dialog.html', 'manager.html']) {
    const s = await page(p);
    await sleep(500);
    const left = (await js(s, `document.body.innerText`)).split('\n').map(x => x.trim()).filter(x => /[A-Za-z]{4}/.test(x) && !/[\u0980-\u09ff]/.test(x) && !/SwiftGet|English|WebVTT|https?:|\.zip|\.txt|127\.0|Experimented|^Downloads\/|^[A-Z0-9 *]+$/.test(x));
    check(`${p} fully in Bengali`, !left.length, left.slice(0, 8).join(' | '));
  }
  const errs = h.logs.filter(l => !/Failed to load resource/.test(l));
  check('no errors in the pages', !errs.length, errs.slice(0, 5).join('\n'));
} catch (e) { console.log('ERROR', e.stack); failures++; }
h.kill(); server.close(); server.closeAllConnections();
console.log(failures ? `${failures} FAILED` : 'ALL PASSED');
process.exit(failures ? 1 : 0);
