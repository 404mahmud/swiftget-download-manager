import './lang.js';
import {
  CATEGORY_NAMES, formatBytes, formatSpeed, formatDuration, formatDate, progressOf,
  statusText, isActive, isRecording, canSaveRecording, send, escapeHtml
} from '../lib/util.js';
import { icon, CATEGORY_ICON } from './icons.js';
import { describeSchedule, speedLimitAt } from '../lib/schedule.js';
import { isLinedUp, lineUp, orderOf } from '../lib/queue.js';
import { getHandle, folderPermission } from '../lib/idb.js';
import { parseChecksum } from '../lib/hash.js';
import { t, tx } from '../lib/i18n.js';

const TOOLBAR = {
  add: ['add', 'Add URL'],
  batch: ['list', 'Add batch'],
  resume: ['play', 'Resume'],
  pause: ['pause', 'Stop'],
  pauseAll: ['stopAll', 'Stop all'],
  delete: ['delete', 'Delete'],
  deleteCompleted: ['sweep', 'Delete completed'],
  resumeAll: ['queue', 'Start queue'],
  scheduler: ['clock', 'Scheduler'],
  options: ['settings', 'Options']
};

const downloads = new Map();
const selected = new Set();
let filter = 'all';
let search = '';
let sort = { key: 'createdAt', dir: -1 };
let lastClicked = null;
let renderQueued = false;

const $ = id => document.getElementById(id);

// ------------------------------------------------------------ toolbar

for (const btn of document.querySelectorAll('.toolbar button')) {
  const [ic, label] = TOOLBAR[btn.dataset.act];
  btn.innerHTML = `${icon(ic)}<span>${t(label)}</span>`;
  btn.addEventListener('click', () => action(btn.dataset.act));
}

$('search').addEventListener('input', e => {
  search = e.target.value.trim().toLowerCase();
  render();
});

for (const th of document.querySelectorAll('th[data-sort]')) {
  th.addEventListener('click', () => {
    const key = th.dataset.sort;
    sort = sort.key === key ? { key, dir: -sort.dir } : { key, dir: 1 };
    render();
  });
}

async function action(act, ids = [...selected]) {
  switch (act) {
    case 'add': send({ cmd: 'openDialog', info: {} }); break;
    case 'batch': send({ cmd: 'openBatch' }); break;
    case 'first': send({ cmd: 'move', id: ids, to: 'top' }); break;
    case 'up': case 'down': send({ cmd: 'move', id: ids, to: act }); break;
    case 'relink': relinkDialog(ids[0]); break;
    case 'verify': verifyDialog(ids[0]); break;
    case 'resume': if (ids.length) send({ cmd: 'resume', id: ids }); break;
    case 'pause': {
      // Stopping a live recording saves it: there would be nothing to continue later.
      const recording = ids.filter(id => downloads.has(id) && isRecording(downloads.get(id)));
      const others = ids.filter(id => !recording.includes(id));
      if (recording.length) send({ cmd: 'finish', id: recording });
      if (others.length) send({ cmd: 'pause', id: others });
      break;
    }
    case 'finish': send({ cmd: 'finish', id: ids.filter(id => downloads.has(id) && canSaveRecording(downloads.get(id))) }); break;
    case 'pauseAll': send({ cmd: 'pauseAll' }); break;
    case 'resumeAll': send({ cmd: 'resumeAll' }); break;
    case 'delete': if (ids.length) confirmDelete(ids); break;
    case 'deleteCompleted': {
      const n = [...downloads.values()].filter(r => r.status === 'completed').length;
      if (!n) return;
      modal(n > 1 ? t('Remove {n} completed downloads from the list?', { n }) : t('Remove 1 completed download from the list?'), t('Files already saved to disk are kept.'), [
        ['Cancel'], ['Remove', 'primary', () => send({ cmd: 'removeCompleted' })]
      ]);
      break;
    }
    case 'scheduler': chrome.tabs.create({ url: chrome.runtime.getURL('options.html#scheduler') }); break;
    case 'queue': if (ids.length) send({ cmd: 'queue', id: ids }); break;
    case 'options': chrome.runtime.openOptionsPage(); break;
    case 'open': openFile(ids[0]); break;
    case 'folder': {
      const r = downloads.get(ids[0]);
      if (r && r.chromeDownloadId) chrome.downloads.show(r.chromeDownloadId);
      else chrome.downloads.showDefaultFolder();
      break;
    }
    case 'progress': send({ cmd: 'openProgress', id: ids[0] }); break;
    case 'redownload': send({ cmd: 'redownload', id: ids[0] }); break;
    case 'copy': {
      const urls = ids.map(id => downloads.get(id)?.url).filter(Boolean).join('\n');
      navigator.clipboard.writeText(urls);
      break;
    }
    case 'page': {
      const r = downloads.get(ids[0]);
      if (r && r.pageUrl) chrome.tabs.create({ url: r.pageUrl });
      break;
    }
    case 'rename': renameDialog(ids[0]); break;
  }
}

function openFile(id) {
  const r = downloads.get(id);
  if (!r) return;
  if (r.status === 'completed' && r.chromeDownloadId) {
    chrome.downloads.open(r.chromeDownloadId);
  } else if (r.status === 'completed') {
    modal(t('Saved file'), `${r.imported ? t('This entry comes from a backup. When it was made, the file was here:') : t('This file was saved straight into your folder:')}<br><b>${escapeHtml(r.localPath || r.filename)}</b><br>${t('Open it from your file manager.')}`, [['OK', 'primary']]);
  } else {
    send({ cmd: 'openProgress', id });
  }
}

// ------------------------------------------------------------ modal

function modal(title, bodyHtml, buttons) {
  $('modal-title').textContent = title;
  $('modal-body').innerHTML = bodyHtml;
  const actions = $('modal-actions');
  actions.textContent = '';
  for (const [label, cls, fn] of buttons) {
    const b = document.createElement('button');
    b.textContent = t(label);
    if (cls) b.className = cls;
    b.addEventListener('click', () => {
      const keep = fn && fn() === false;
      if (!keep) $('modal').hidden = true;
    });
    actions.appendChild(b);
  }
  $('modal').hidden = false;
  const primary = actions.querySelector('.primary');
  if (primary) primary.focus();
}

function confirmDelete(ids) {
  const anyDone = ids.some(id => downloads.get(id)?.status === 'completed');
  const question = ids.length === 1 ? t('Remove "{name}" from the list? Unfinished data will be discarded.', { name: escapeHtml(downloads.get(ids[0])?.filename) })
    : t('Remove {n} downloads from the list? Unfinished data will be discarded.', { n: ids.length });
  modal(t('Delete downloads'), question +
    (anyDone ? `<label><input type="checkbox" id="delfile"> ${t('Also delete the downloaded file(s) from disk')}</label>` : ''), [
    ['Cancel'],
    ['Delete', 'primary', () => {
      const deleteFile = !!document.getElementById('delfile')?.checked;
      send({ cmd: 'remove', id: ids, deleteFile });
      ids.forEach(id => selected.delete(id));
    }]
  ]);
}

function renameDialog(id) {
  const r = downloads.get(id);
  if (!r || r.status === 'completed') return;
  modal(t('Rename'), `<input type="text" id="newname" value="${escapeHtml(r.filename)}">`, [
    ['Cancel'],
    ['Save', 'primary', () => {
      const v = document.getElementById('newname').value.trim();
      if (v) send({ cmd: 'rename', id, filename: v });
    }]
  ]);
  setTimeout(() => {
    const inp = document.getElementById('newname');
    inp.focus();
    inp.setSelectionRange(0, r.filename.lastIndexOf('.') > 0 ? r.filename.lastIndexOf('.') : r.filename.length);
  });
}

// ------------------------------------------------------------ new link for a download

function relinkDialog(id) {
  const r = downloads.get(id);
  if (!r) return;
  const say = (text, bad) => { const el = $('relink-note'); if (el) { el.textContent = text; el.className = bad ? 'err' : 'muted'; } };
  const go = restart => {
    const url = $('relink-url').value.trim();
    say(t('Checking…'));
    send({ cmd: 'relink', id, url, restart }).then(res => {
      if (res && res.ok) { $('modal').hidden = true; return; }
      if (!res || res.error) return say(tx((res && res.error) || 'Could not check the file.'), true);
      say(`${tx(res.why)}. ${t('You can download the new file from the beginning instead.')}`, true);
      $('relink-restart').hidden = false;
    });
    return false;
  };
  modal(t('Refresh link'), `${t('Paste a new link to the same file. The download continues where it stopped.')}
    <input type="text" id="relink-url" placeholder="https://" spellcheck="false">
    <div id="relink-note" class="muted"></div>
    <button id="relink-restart" hidden>${t('Start again with the new link')}</button>
    ${r.pageUrl ? `<button id="relink-page">${t('Get it from the page')}</button><div class="muted">${t('Opens the page. Click its download link there and SwiftGet uses the new address for this download.')}</div>` : ''}`,
  [['Cancel'], ['Continue', 'primary', () => go(false)]]);
  $('relink-restart').addEventListener('click', () => go(true));
  if (r.pageUrl) $('relink-page').addEventListener('click', () => { send({ cmd: 'waitForLink', id }); $('modal').hidden = true; });
  $('relink-url').focus();
}

// ------------------------------------------------------------ file check

// Files saved straight into the chosen folder can be read; Chrome's downloads folder cannot.
async function savedFile(r) {
  if (!r.direct || !r.diskName) return null;
  try {
    let dir = await getHandle('root');
    if (!dir || (await dir.queryPermission({ mode: 'read' })) !== 'granted') return null;
    for (const d of r.savePath.split('/').slice(0, -1)) dir = await dir.getDirectoryHandle(d);
    return await (await dir.getFileHandle(r.diskName)).getFile();
  } catch { return null; }
}

let hashWorker = null;
function hash(file, algo, onProgress) {
  if (hashWorker) hashWorker.terminate(); // only the newest check matters
  const w = hashWorker = new Worker('hasher.js', { type: 'module' });
  return new Promise((resolve, reject) => {
    w.onmessage = e => (e.data.hex ? resolve(e.data.hex) : e.data.error ? reject(new Error(e.data.error)) : onProgress(e.data.progress));
    w.onerror = () => reject(new Error('Could not check the file.'));
    w.postMessage({ id: 1, file, algo });
  });
}

function verifyDialog(id) {
  const r = downloads.get(id);
  if (!r || r.status !== 'completed') return;
  const known = {}; // algorithm -> hash of the chosen file
  if (r.check) known[r.check.algo] = r.check.hex;
  let file = null;
  modal(t('Check file'), `${t('Compares the file with the checksum shown on the website (SHA-256, SHA-1 or MD5), to be sure it is complete and unchanged.')}
    <input type="text" id="sum" placeholder="${t('Paste the checksum here')}" value="${escapeHtml(r.expected || '')}" spellcheck="false">
    <label id="sum-pick">${t('Choose the downloaded file:')} <input type="file" id="sum-file"></label>
    <div id="sum-hash" class="mono"></div><div id="sum-result"></div>`, [['Close', 'primary', () => { if (hashWorker) hashWorker.terminate(); }]]);
  const show = async () => {
    const want = parseChecksum($('sum').value);
    const algo = want ? want.algo : Object.keys(known)[0] || 'SHA-256';
    if (!known[algo] && file) {
      try {
        known[algo] = await hash(file, algo, p => { if ($('sum-hash')) $('sum-hash').textContent = `${t('Checking the file…')} ${Math.round(p * 100)}%`; });
      } catch (e) { if ($('sum-result')) $('sum-result').textContent = tx(e.message); return; }
    }
    if (!$('sum-hash')) return; // closed meanwhile
    $('sum-hash').textContent = known[algo] ? `${algo}: ${known[algo]}` : '';
    const typed = $('sum').value.trim();
    const el = $('sum-result');
    el.className = 'muted';
    el.textContent = typed && !want ? t('This does not look like a SHA-256, SHA-1 or MD5 checksum.') : '';
    if (!want || !known[algo]) return;
    const ok = known[algo] === want.hex;
    el.className = ok ? 'ok' : 'err';
    el.textContent = ok ? t('The file matches the checksum.') : t('The file does NOT match. It may be damaged or changed; download it again.');
  };
  $('sum').addEventListener('input', show);
  $('sum-file').addEventListener('change', e => { file = e.target.files[0]; for (const k of Object.keys(known)) delete known[k]; show(); });
  savedFile(r).then(f => { if (f && !file) { file = f; if ($('sum-pick')) $('sum-pick').hidden = true; } show(); });
}

// ------------------------------------------------------------ sidebar

const FILTERS = [
  { grp: 'Categories' },
  { id: 'all', label: 'All downloads', icon: 'all', test: () => true },
  ...CATEGORY_NAMES.map(c => ({ id: 'cat:' + c, label: c, icon: CATEGORY_ICON[c], sub: true, test: r => r.category === c })),
  { grp: 'Status' },
  { id: 'active', label: 'Downloading', icon: 'download', test: r => isActive(r) || r.status === 'waiting' },
  { id: 'unfinished', label: 'Unfinished', icon: 'unfinished', test: r => r.status !== 'completed' },
  { id: 'finished', label: 'Finished', icon: 'finished', test: r => r.status === 'completed' },
  { id: 'queued', label: 'Queued', icon: 'queue', test: isLinedUp }
];

function renderSide() {
  const all = [...downloads.values()];
  $('side').innerHTML = FILTERS.map(f => {
    if (f.grp) return `<div class="grp">${t(f.grp)}</div>`;
    const n = all.filter(f.test).length;
    return `<div class="cat${f.sub ? ' sub' : ''}${filter === f.id ? ' active' : ''}" data-id="${f.id}">${icon(f.icon)}<span>${t(f.label)}</span><span class="n">${n || ''}</span></div>`;
  }).join('');
}

$('side').addEventListener('click', e => {
  const el = e.target.closest('.cat');
  if (!el) return;
  // The queue is shown in the order it will be downloaded.
  if (el.dataset.id === 'queued') sort = { key: 'order', dir: 1 };
  else if (sort.key === 'order') sort = { key: 'createdAt', dir: -1 };
  filter = el.dataset.id;
  selected.clear();
  render();
});

// ------------------------------------------------------------ table

function visibleRows() {
  const f = FILTERS.find(x => x.id === filter) || FILTERS[1];
  let rows = [...downloads.values()].filter(f.test);
  if (search) rows = rows.filter(r => (r.filename + ' ' + r.url).toLowerCase().includes(search));
  const k = sort.key;
  rows.sort((a, b) => {
    let va = a[k], vb = b[k];
    if (k === 'order') return (orderOf(a) - orderOf(b)) * sort.dir;
    if (k === 'status') { va = progressOf(a) ?? -1; vb = progressOf(b) ?? -1; }
    if (typeof va === 'string' || typeof vb === 'string') return String(va || '').localeCompare(String(vb || '')) * sort.dir;
    return ((va ?? -1) - (vb ?? -1)) * sort.dir;
  });
  return rows;
}

function rowHtml(r, place) {
  const p = progressOf(r);
  const st = r.status;
  const barCls = st === 'completed' ? 'done' : st === 'paused' || st === 'queued' ? 'paused' : st === 'error' ? 'error' : '';
  const indet = (st === 'downloading' || st === 'connecting') && p === null ? ' indet' : '';
  const size = r.size ? formatBytes(r.size) : r.downloaded ? formatBytes(r.downloaded) + '+' : '';
  const damaged = st === 'completed' && !!r.check && r.check.ok === false;
  const statusTitle = r.error ? ` title="${escapeHtml(tx(r.error))}"` : '';
  const showBar = st !== 'completed' && (p !== null || indet);
  return `<tr data-id="${r.id}" class="${selected.has(r.id) ? 'sel' : ''}">
    <td class="name" title="${escapeHtml(r.filename)}"><div class="nm">${icon(CATEGORY_ICON[r.category] || 'file', `icon st-${st}`)}<span class="ellipsis">${escapeHtml(r.filename)}</span></div></td>
    <td>${size}</td>
    <td${statusTitle}><div class="stat"><span class="${st === 'error' || damaged ? 'err' : st === 'completed' ? 'ok' : ''}">${escapeHtml(statusText(r))}${place ? ` · ${place}` : ''}</span>${showBar ? `<div class="bar ${barCls}${indet}"><i style="width:${((p || 0) * 100).toFixed(1)}%"></i></div>` : ''}</div></td>
    <td>${st === 'downloading' ? formatDuration(r.eta) : ''}</td>
    <td>${st === 'downloading' ? formatSpeed(r.speed) : ''}</td>
    <td>${formatDate(r.lastTry || r.createdAt)}</td>
    <td class="desc" title="${escapeHtml(r.url)}">${escapeHtml(tx(r.error) || r.description || r.url)}</td>
  </tr>`;
}

function render() {
  renderQueued = false;
  renderSide();
  const rows = visibleRows();
  const line = lineUp(downloads.values());
  const places = new Map(line.length > 1 ? line.map((r, i) => [r.id, i + 1]) : []); // place in the queue
  for (const id of [...selected]) if (!downloads.has(id)) selected.delete(id);
  $('rows').innerHTML = rows.map(r => rowHtml(r, places.get(r.id))).join('');
  $('empty').hidden = rows.length > 0;
  for (const th of document.querySelectorAll('th[data-sort]')) {
    th.classList.toggle('asc', th.dataset.sort === sort.key && sort.dir === 1);
    th.classList.toggle('desc', th.dataset.sort === sort.key && sort.dir === -1);
  }
  renderStatus();
  updateToolbar();
}

function queueRender() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(render);
}

function renderStatus() {
  const all = [...downloads.values()];
  const active = all.filter(r => r.status === 'downloading');
  const speed = active.reduce((s, r) => s + (r.speed || 0), 0);
  const waiting = all.filter(r => r.status === 'waiting').length;
  $('statusbar').innerHTML = `
    <span>${t('Active:')} <b>${active.length}</b></span>
    <span>${t('Waiting:')} <b>${waiting}</b></span>
    <span>${t('Total speed:')} <b>${formatSpeed(speed) || '0 B/s'}</b></span>
    ${speedLimitAt(settingsCache) ? `<span>${t('Speed limit:')} <b>${formatSpeed(speedLimitAt(settingsCache) * 1024)}</b></span>` : ''}
    <span>${t('Items:')} <b>${all.length}</b></span>
    <span>${t('Selected:')} <b>${selected.size}</b></span>
    ${describeSchedule(settingsCache) ? `<span>${t('Scheduler:')} <b>${escapeHtml(describeSchedule(settingsCache))}</b></span>` : ''}`;
}

function updateToolbar() {
  const sel = [...selected].map(id => downloads.get(id)).filter(Boolean);
  const btn = act => document.querySelector(`.toolbar button[data-act="${act}"]`);
  btn('resume').disabled = !sel.some(r => ['paused', 'error', 'queued'].includes(r.status));
  btn('pause').disabled = !sel.some(r => isActive(r) || r.status === 'waiting' || r.retryAt);
  btn('delete').disabled = !sel.length;
}

$('rows').addEventListener('mousedown', e => {
  const tr = e.target.closest('tr');
  if (!tr) return;
  const id = tr.dataset.id;
  if (e.button === 2 && selected.has(id)) return;
  if (e.shiftKey && lastClicked) {
    const ids = visibleRows().map(r => r.id);
    const a = ids.indexOf(lastClicked), b = ids.indexOf(id);
    if (!e.ctrlKey) selected.clear();
    for (let i = Math.min(a, b); i <= Math.max(a, b); i++) selected.add(ids[i]);
  } else if (e.ctrlKey || e.metaKey) {
    selected.has(id) ? selected.delete(id) : selected.add(id);
    lastClicked = id;
  } else {
    selected.clear();
    selected.add(id);
    lastClicked = id;
  }
  for (const row of $('rows').children) row.classList.toggle('sel', selected.has(row.dataset.id));
  renderStatus();
  updateToolbar();
});

$('rows').addEventListener('dblclick', e => {
  const tr = e.target.closest('tr');
  if (tr) openFile(tr.dataset.id);
});

document.querySelector('.list').addEventListener('mousedown', e => {
  if (!e.target.closest('tr') && !e.target.closest('thead') && e.button === 0) {
    selected.clear();
    render();
  }
});

// ------------------------------------------------------------ context menu

$('rows').addEventListener('contextmenu', e => {
  const tr = e.target.closest('tr');
  if (!tr) return;
  e.preventDefault();
  const ids = [...selected];
  const r = downloads.get(tr.dataset.id);
  const done = r.status === 'completed';
  const canResume = ids.some(id => ['paused', 'error', 'queued'].includes(downloads.get(id)?.status));
  const canPause = ids.some(id => { const x = downloads.get(id); return x && (isActive(x) || x.status === 'waiting' || x.retryAt); });
  const inLine = ids.some(id => downloads.has(id) && isLinedUp(downloads.get(id)));
  const items = [
    ['open', done ? 'Open' : 'Show progress', done ? 'open' : 'download', true],
    ['folder', 'Open folder', 'folder', done],
    '-',
    ['resume', 'Resume', 'play', canResume],
    ['pause', isRecording(r) ? 'Stop and save' : 'Stop', 'pause', canPause],
    ...(ids.some(id => { const x = downloads.get(id); return x && canSaveRecording(x); }) ? [['finish', 'Save recording', 'finished', true]] : []),
    ['queue', 'Move to queue', 'queue', ids.some(id => { const x = downloads.get(id); return x && (isActive(x) || ['waiting', 'paused', 'error'].includes(x.status)); })],
    ...(inLine ? [['first', 'Download first', 'first', true], ['up', 'Move up', 'up', true], ['down', 'Move down', 'down', true]] : []),
    ['redownload', 'Redownload', 'refresh', ids.length === 1],
    ...(done ? [['verify', 'Check file…', 'check', ids.length === 1]] : [['relink', 'Refresh link…', 'link', ids.length === 1 && !isRecording(r)]]),
    ['rename', 'Rename…', 'doc', ids.length === 1 && !done],
    '-',
    ['copy', 'Copy address', 'link', true],
    ['page', 'Go to download page', 'open', !!r.pageUrl],
    '-',
    ['delete', 'Delete', 'delete', true]
  ];
  const menu = $('ctx');
  menu.innerHTML = items.map(it => it === '-' ? '<hr>' :
    `<div data-act="${it[0]}" class="${it[3] ? '' : 'dis'}">${icon(it[2])}${t(it[1])}</div>`).join('');
  menu.hidden = false;
  const { innerWidth: w, innerHeight: h } = window;
  const rect = menu.getBoundingClientRect();
  menu.style.left = Math.min(e.clientX, w - rect.width - 4) + 'px';
  menu.style.top = Math.min(e.clientY, h - rect.height - 4) + 'px';
});

$('ctx').addEventListener('click', e => {
  const el = e.target.closest('[data-act]');
  if (!el) return;
  $('ctx').hidden = true;
  action(el.dataset.act);
});

document.addEventListener('mousedown', e => {
  if (!e.target.closest('#ctx')) $('ctx').hidden = true;
});

document.addEventListener('keydown', e => {
  if (e.target.matches('input, textarea')) {
    if (e.key === 'Escape') e.target.blur();
    return;
  }
  if (!$('modal').hidden) {
    if (e.key === 'Escape') $('modal').hidden = true;
    return;
  }
  if (e.key === 'Delete' && selected.size) action('delete');
  else if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown') && selected.size) {
    e.preventDefault();
    action(e.key === 'ArrowUp' ? 'up' : 'down');
  }
  else if (e.key === 'Enter' && selected.size) openFile([...selected][0]);
  else if ((e.ctrlKey || e.metaKey) && e.key === 'a') {
    e.preventDefault();
    visibleRows().forEach(r => selected.add(r.id));
    render();
  } else if (e.key === 'Escape') $('ctx').hidden = true;
});

// ------------------------------------------------------------ data

chrome.runtime.onMessage.addListener(msg => {
  if (msg.type === 'update' && msg.rec) {
    downloads.set(msg.rec.id, msg.rec);
    queueRender();
  } else if (msg.type === 'removed') {
    downloads.delete(msg.id);
    selected.delete(msg.id);
    queueRender();
  }
});

// ------------------------------------------------------------ folder permission

let settingsCache = {};
async function checkFolder() {
  const banner = $('banner');
  if (!settingsCache.directSave) { banner.hidden = true; return; }
  const state = await folderPermission(false).catch(() => 'none');
  const root = await getHandle('root').catch(() => null);
  banner.hidden = state === 'granted' || !root;
  if (root) $('banner-text').textContent = t('SwiftGet needs your permission to keep saving into the "{name}" folder.', { name: root.name });
}

$('grant').addEventListener('click', async () => {
  const state = await folderPermission(true).catch(() => 'denied');
  if (state === 'granted') {
    const stuck = [...downloads.values()].filter(r => r.status === 'error' && /^PERMISSION/.test(r.error || '')).map(r => r.id);
    if (stuck.length) send({ cmd: 'resume', id: stuck });
  }
  checkFolder();
});

chrome.runtime.onMessage.addListener(msg => {
  if (msg.type === 'settings') { settingsCache = msg.settings; checkFolder(); renderStatus(); }
  if (msg.type === 'update' && msg.rec && /^PERMISSION/.test(msg.rec.error || '')) checkFolder();
});

// ------------------------------------------------------------ new version

let newest = null;
function showUpdate(u) {
  newest = u;
  $('update').hidden = !u || !u.available || localStorage.hiddenUpdate === u.version;
  if (u && u.available) $('update-text').textContent = t('SwiftGet {version} is available. You have {current}.', { version: u.version, current: u.current });
}
$('update-get').addEventListener('click', () => chrome.tabs.create({ url: newest.page }));
$('update-hide').addEventListener('click', () => { localStorage.hiddenUpdate = newest.version; showUpdate(newest); });
chrome.runtime.onMessage.addListener(msg => { if (msg.type === 'newversion') showUpdate(msg); });
send({ cmd: 'getUpdate' }).then(showUpdate);

async function load() {
  const res = await send({ cmd: 'list' });
  if (res && res.downloads) {
    downloads.clear();
    res.downloads.forEach(r => downloads.set(r.id, r));
    settingsCache = res.settings || {};
    checkFolder();
  }
  render();
}

load();
// Refresh the "time ago"/status occasionally and recover from a sleeping worker.
setInterval(load, 30000);
