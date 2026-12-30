import './lang.js';
import { t, tx } from '../lib/i18n.js';
import { formatBytes, formatSpeed, formatDuration, progressOf, statusText, send, isActive, isLive, isRecording, canSaveRecording, escapeHtml } from '../lib/util.js';
import { icon, CATEGORY_ICON } from './icons.js';

const id = new URLSearchParams(location.search).get('id');
const $ = x => document.getElementById(x);
let rec = null;
let settings = {};
let detailsHidden = false;

function cssVar(name) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

function drawMap() {
  const c = $('map');
  const w = c.clientWidth, h = c.clientHeight;
  const dpr = devicePixelRatio || 1;
  if (c.width !== Math.round(w * dpr)) { c.width = Math.round(w * dpr); c.height = Math.round(h * dpr); }
  const ctx = c.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = cssVar('--bar-bg');
  ctx.fillRect(0, 0, w, h);
  const accent = cssVar('--accent'), ok = cssVar('--ok');

  if (rec.type !== 'http') {
    const { total, done } = rec.hls || {};
    if (!total) return;
    ctx.fillStyle = rec.status === 'completed' ? ok : accent;
    ctx.fillRect(0, 0, (done / total) * w, h);
    // Tick marks for segments when there aren't too many.
    if (total <= 300) {
      ctx.fillStyle = 'rgba(0,0,0,.12)';
      for (let i = 1; i < total; i++) ctx.fillRect(Math.round((i / total) * w), 0, 1, h);
    }
    return;
  }
  const size = rec.size;
  if (!size || !rec.segments || !rec.segments.length) {
    if (rec.status === 'completed') { ctx.fillStyle = ok; ctx.fillRect(0, 0, w, h); }
    return;
  }
  for (const s of rec.segments) {
    const x = (s.start / size) * w;
    const filled = (s.pos / size) * w;
    ctx.fillStyle = rec.status === 'completed' ? ok : accent;
    ctx.fillRect(x, 0, Math.max(filled, s.pos ? 1 : 0), h);
    if (s.active) {
      ctx.fillStyle = '#ffb300';
      ctx.fillRect(x + filled - 1, 0, 2, h);
    }
    ctx.fillStyle = 'rgba(0,0,0,.25)';
    ctx.fillRect(Math.round(x), 0, 1, h);
  }
}

function renderConns() {
  const body = $('conns');
  if (rec.type !== 'http') {
    $('seg-label').textContent = t('Stream segments');
    const h = rec.hls || {};
    if (isLive(rec)) {
      $('seg-count').textContent = [h.done ? t('{n} segments', { n: h.done }) : '', h.missed ? t('{n} missed', { n: h.missed }) : '', h.joined ? t('video + audio joined') : '', h.quality].filter(Boolean).join(' · ');
    } else $('seg-count').textContent = h.total ? `${t('{n} segments', { n: `${h.done} / ${h.total}` })}${h.joined ? ` · ${t('video + audio joined')}` : ''}${h.quality ? ' · ' + h.quality : ''}` : '';
    $('conns-wrap').hidden = true;
    return;
  }
  const segs = rec.segments || [];
  const activeN = segs.filter(s => s.active).length;
  $('seg-count').textContent = segs.length ? t('{a} active · {n} parts', { a: activeN, n: segs.length }) : '';
  $('conns-wrap').hidden = !segs.length;
  body.innerHTML = segs.map((s, i) => {
    const len = s.end !== null ? s.end - s.start + 1 : null;
    const done = len !== null && s.pos >= len;
    const info = done ? 'Complete' : s.active ? 'Receiving data…' : isActive(rec) ? 'Idle' : 'Paused';
    return `<tr><td>${i + 1}</td><td>${formatBytes(s.start, 1)} – ${s.end !== null ? formatBytes(s.end + 1, 1) : '?'}</td>
      <td>${formatBytes(s.pos)}${len ? ` (${Math.floor((s.pos / len) * 100)}%)` : ''}</td><td>${t(info)}</td></tr>`;
  }).join('');
}

function render() {
  if (!rec) return;
  const done = rec.status === 'completed';
  document.title = done ? t(isLive(rec) ? 'Recording saved' : 'Download complete') : `${progressOf(rec) !== null ? Math.floor(progressOf(rec) * 100) + '% ' : ''}${rec.filename}`;
  $('ico').innerHTML = icon(CATEGORY_ICON[rec.category] || 'file');
  $('name').textContent = rec.filename;
  $('url').textContent = rec.source ? t('{url} (now from a mirror)', { url: rec.source }) : rec.url;

  for (const el of ['details-view', 'bar-wrap', 'segments-view', 'actions-active', 'active']) $(el).hidden = done;
  $('done').hidden = !done;
  $('actions-done').hidden = !done;

  if (done) {
    $('done-name').textContent = rec.filename;
    $('done-path').textContent = rec.localPath || '';
    // Files saved straight into your folder aren't known to Chrome's download list.
    $('open').hidden = $('folder').hidden = !rec.chromeDownloadId;
    $('done-title').textContent = t(isLive(rec) ? 'Recording saved' : 'Download complete');
    $('done-size').textContent = formatBytes(rec.size) + (isLive(rec) ? ` · ${formatDuration(rec.hls.seconds)}` : '');
    const { endReason, missed } = rec.hls || {};
    const { check } = rec;
    $('done-note').className = check && check.ok === false ? 'err' : 'muted';
    $('done-note').textContent = isLive(rec) ? [tx(endReason), missed ? t('Pieces that could not be recorded: {n}', { n: missed }) : ''].filter(Boolean).join(' · ')
      : !check ? '' : check.ok === null ? `${check.algo}: ${check.hex}`
      : check.ok ? t('The file matches the checksum.') : t('The file does NOT match. It may be damaged or changed; download it again.');
    $('noshow').checked = !settings.showComplete;
    return;
  }

  $('segments-view').hidden = detailsHidden;
  $('toggle').textContent = t(detailsHidden ? 'Show details' : 'Hide details');
  const later = rec.retryAt ? '<br>' + escapeHtml(statusText(rec)) : '';
  $('status').innerHTML = rec.status === 'error'
    ? `<span class="err">${escapeHtml(tx(rec.error) || t('Error'))}${later}</span>` : statusText(rec);
  $('size').textContent = rec.size ? formatBytes(rec.size) : t(isLive(rec) ? 'Live stream' : rec.type !== 'http' ? 'Unknown (stream)' : 'Unknown');
  const p = progressOf(rec);
  $('downloaded').textContent = `${formatBytes(rec.downloaded || 0)}${p !== null ? ` (${(p * 100).toFixed(2)}%)` : ''}`;
  const moving = rec.status === 'downloading' || (rec.status === 'saving' && rec.handoff);
  $('speed').textContent = moving ? formatSpeed(rec.speed) || '0 B/s' : '';
  $('eta').textContent = moving ? formatDuration(rec.eta) : '';
  $('resume').innerHTML = rec.resumable === null || rec.resumable === undefined ? `<span class="muted">${t('Checking…')}</span>`
    : rec.resumable ? `<span class="ok">${t('Yes')}</span>` : `<span class="err">${t('No')}</span>`;

  const bar = $('bar');
  bar.className = 'bar big' + (rec.status === 'paused' || rec.status === 'queued' ? ' paused' : rec.status === 'error' ? ' error' : '') +
    (p === null && isActive(rec) ? ' indet' : '');
  bar.firstElementChild.style.width = `${((p || 0) * 100).toFixed(2)}%`;

  const running = isActive(rec) || rec.status === 'waiting';
  $('pause').textContent = t(running ? 'Pause' : rec.retryAt ? 'Try now' : 'Resume');
  $('pause').disabled = rec.status === 'saving' && !(rec.handoff && rec.chromeDownloadId);
  const canFinish = isRecording(rec) || canSaveRecording(rec);
  $('finish').hidden = !canFinish;
  $('finish').textContent = t(isRecording(rec) ? 'Stop and save' : 'Save recording');
  $('map').hidden = isLive(rec);
  drawMap();
  renderConns();
}

$('pause').addEventListener('click', () => {
  const running = isActive(rec) || rec.status === 'waiting';
  send({ cmd: running ? 'pause' : 'resume', id });
});
$('finish').addEventListener('click', () => send({ cmd: 'finish', id }));
$('cancel').addEventListener('click', async () => {
  if (isActive(rec) || rec.retryAt || rec.status === 'waiting') await send({ cmd: 'pause', id });
  window.close();
});
$('toggle').addEventListener('click', () => {
  detailsHidden = !detailsHidden;
  render();
});
$('open').addEventListener('click', () => {
  if (rec.chromeDownloadId) chrome.downloads.open(rec.chromeDownloadId);
  window.close();
});
$('folder').addEventListener('click', () => {
  if (rec.chromeDownloadId) chrome.downloads.show(rec.chromeDownloadId);
  window.close();
});
$('close').addEventListener('click', () => window.close());
$('noshow').addEventListener('change', e => send({ cmd: 'setSettings', settings: { showComplete: !e.target.checked } }));
document.addEventListener('keydown', e => { if (e.key === 'Escape') window.close(); });

chrome.runtime.onMessage.addListener(msg => {
  if (msg.type === 'update' && msg.rec && msg.rec.id === id) {
    rec = msg.rec;
    render();
  } else if (msg.type === 'removed' && msg.id === id) {
    window.close();
  } else if (msg.type === 'settings') {
    settings = msg.settings;
  }
});

window.addEventListener('resize', () => rec && render());

(async () => {
  const res = await send({ cmd: 'get', id });
  if (!res || !res.rec) {
    document.body.innerHTML = `<p class="muted">${t('This download no longer exists.')}</p>`;
    return;
  }
  rec = res.rec;
  settings = res.settings || {};
  render();
})();
