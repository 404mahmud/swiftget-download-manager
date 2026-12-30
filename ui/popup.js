import './lang.js';
import { t, tx } from '../lib/i18n.js';
import { formatBytes, formatSpeed, progressOf, statusText, isActive, isRecording, send, escapeHtml } from '../lib/util.js';
import { icon } from './icons.js';

const $ = x => document.getElementById(x);
let tabId = null;
let downloads = new Map();

$('manager').innerHTML = `${icon('all')}${t('Manager')}`;
$('add').innerHTML = `${icon('add')}${t('Add URL')}`;
$('opts').innerHTML = `${icon('settings')}${t('Options')}`;
$('manager').onclick = () => { send({ cmd: 'openManager' }); window.close(); };
$('add').onclick = () => { send({ cmd: 'openDialog', info: {} }); window.close(); };
$('opts').onclick = () => { chrome.runtime.openOptionsPage(); window.close(); };
$('capture').onchange = e => send({ cmd: 'setSettings', settings: { capture: e.target.checked } });
let logOpen = false;
$('show-log').onclick = () => {
  logOpen = !logOpen;
  $('log').hidden = !logOpen;
  $('media').hidden = logOpen;
  $('show-log').textContent = logOpen ? t('Back to media') : t('Detection log');
  if (logOpen) loadLog();
};

async function loadLog() {
  const res = await send({ cmd: 'getLog', tabId });
  const log = ((res && res.log) || []).slice().reverse();
  if (!log.length) {
    $('log').innerHTML = `<div class="row muted">${t('Nothing media-like seen on this tab yet. Reload the page and start the video, then look again.')}</div>`;
    return;
  }
  $('log').innerHTML = log.map(e => {
    const cls = /^added/.test(e.decision) ? 'add' : /^(skipped|checked)/.test(e.decision) ? 'skip' : '';
    const time = new Date(e.time).toLocaleTimeString();
    return `<div class="row"><div class="d ${cls}">${escapeHtml(tx(e.decision))}</div>
      <div class="u">${escapeHtml(e.url)}</div>
      <div class="muted">${time}${e.reqType ? ' · ' + escapeHtml(e.reqType) : ''}${e.ct ? ' · ' + escapeHtml(e.ct) : ''}${e.status ? ' · HTTP ' + e.status : ''}</div></div>`;
  }).join('');
}

$('clear-media').onclick = () => send({ cmd: 'clearMedia', tabId }).then(loadMedia);

async function loadMedia() {
  const res = await send({ cmd: 'getMedia', tabId });
  const items = (res && res.items) || [];
  $('clear-media').hidden = !items.length;
  if (!items.length) {
    $('media').innerHTML = `<div class="empty">${t('No video or audio detected yet. Start playing the media, then open this panel again.')}</div>`;
    return;
  }
  $('media').innerHTML = items.slice().reverse().map(it => `
    <div class="item">
      ${icon(it.kind === 'hls' ? 'video' : (it.mime || '').startsWith('audio') ? 'music' : 'video')}
      <div class="meta">
        <div class="t ellipsis" title="${escapeHtml(it.url)}">${escapeHtml(it.title || it.name)}</div>
        <div class="s ellipsis">${escapeHtml(tx(it.label || ''))}${it.size ? ' · ' + formatBytes(it.size) : ''}</div>
      </div>
      <button data-key="${escapeHtml(it.key)}">${t('Download')}</button>
    </div>`).join('');
}

$('media').addEventListener('click', e => {
  const b = e.target.closest('button[data-key]');
  if (!b) return;
  send({ cmd: 'downloadMedia', key: b.dataset.key, tabId });
  window.close();
});

function renderDownloads() {
  const list = [...downloads.values()]
    .filter(r => r.status !== 'completed' || Date.now() - (r.completedAt || 0) < 3600e3)
    .sort((a, b) => (isActive(b) - isActive(a)) || b.createdAt - a.createdAt)
    .slice(0, 6);
  if (!list.length) {
    $('active').innerHTML = `<div class="empty">${t('Nothing downloading. Click any download link and SwiftGet takes over.')}</div>`;
    return;
  }
  $('active').innerHTML = list.map(r => {
    const p = progressOf(r);
    const running = isActive(r) || r.status === 'waiting' || !!r.retryAt;
    const cls = r.status === 'completed' ? 'done' : r.status === 'error' ? 'error' : running ? '' : 'paused';
    const sub = [r.status === 'error' && r.retryAt ? tx(r.error) : '', statusText(r), r.status === 'downloading' ? formatSpeed(r.speed) : '', r.size ? formatBytes(r.size) : ''].filter(Boolean).join(' · ');
    const btn = r.status === 'completed' ? '' : `<button class="icon-btn" data-toggle="${r.id}" title="${t(isRecording(r) ? 'Stop and save' : running ? 'Pause' : 'Resume')}">${icon(running ? 'pause' : 'play')}</button>`;
    return `<div class="item" data-id="${r.id}">
      <div class="meta" style="cursor:pointer">
        <div class="t ellipsis">${escapeHtml(r.filename)}</div>
        <div class="s ellipsis ${r.status === 'error' ? 'err' : ''}">${escapeHtml(r.status === 'error' && !r.retryAt ? tx(r.error) || sub : sub)}</div>
        ${r.status !== 'completed' ? `<div class="bar ${cls}${p === null && running ? ' indet' : ''}"><i style="width:${((p || 0) * 100).toFixed(1)}%"></i></div>` : ''}
      </div>${btn}</div>`;
  }).join('');
}

$('active').addEventListener('click', e => {
  const t = e.target.closest('[data-toggle]');
  if (t) {
    const r = downloads.get(t.dataset.toggle);
    const running = isActive(r) || r.status === 'waiting' || !!r.retryAt;
    send({ cmd: isRecording(r) ? 'finish' : running ? 'pause' : 'resume', id: r.id });
    return;
  }
  const item = e.target.closest('.item[data-id]');
  if (item) {
    const r = downloads.get(item.dataset.id);
    if (r.status === 'completed' && r.chromeDownloadId) chrome.downloads.open(r.chromeDownloadId);
    else send({ cmd: 'openProgress', id: r.id });
    window.close();
  }
});

chrome.runtime.onMessage.addListener(msg => {
  if (msg.type === 'update' && msg.rec) {
    downloads.set(msg.rec.id, msg.rec);
    renderDownloads();
  } else if (msg.type === 'removed') {
    downloads.delete(msg.id);
    renderDownloads();
  } else if (msg.type === 'media' && msg.tabId === tabId) {
    loadMedia();
  } else if (msg.type === 'detectlog' && msg.tabId === tabId && logOpen) {
    loadLog();
  }
});

(async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  tabId = tab ? tab.id : null;
  const res = await send({ cmd: 'list' });
  if (res) {
    $('capture').checked = res.settings.capture;
    res.downloads.forEach(r => downloads.set(r.id, r));
  }
  renderDownloads();
  loadMedia();
  const u = await send({ cmd: 'getUpdate' });
  if (u && u.available) {
    $('update').hidden = false;
    $('update-get').textContent = t('SwiftGet {version} is available. You have {current}.', { version: u.version, current: u.current });
    $('update-get').onclick = () => { chrome.tabs.create({ url: u.page }); window.close(); };
  }
})();
