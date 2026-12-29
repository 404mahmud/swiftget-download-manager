import './lang.js';
import { t, tx } from '../lib/i18n.js';
import {
  CATEGORY_NAMES, categoryFor, filenameFromUrl, sanitizeFilename, ensureExtension, extOf,
  formatBytes, formatDuration, send, escapeHtml
} from '../lib/util.js';
import { icon } from './icons.js';
import { pickSubtitles, subtitleLabel } from '../lib/subs.js';
import { ruleFor } from '../lib/rules.js';
import { parseChecksum } from '../lib/hash.js';

const $ = x => document.getElementById(x);
const token = new URLSearchParams(location.search).get('t');
let info = {};
let settings = {};
let type = 'http';          // 'http' | 'hls' | 'dash'
let stream = null;          // { variants, audio } for HLS, { videos, audios } for DASH
let nameEdited = false;
let catEdited = false;
let probeSeq = 0;
let blocked = false;
let rule = null;            // the rule for this website, if there is one

function setName(name) {
  $('filename').value = sanitizeFilename(name);
  if (!catEdited) $('category').value = categoryFor($('filename').value);
  updateSaveTo();
}

function replaceExt(name, ext) {
  const cur = extOf(name);
  const base = cur ? name.slice(0, -(cur.length + 1)) : name;
  return `${base}.${ext}`;
}

function setExt(ext) {
  if (!nameEdited) setName(replaceExt($('filename').value || 'video', ext));
}

function updateSaveTo() {
  const cat = $('category').value;
  const sub = rule && rule.folder ? `${rule.folder}/` : settings.categoryFolders && cat !== 'General' ? `${cat}/` : '';
  const root = settings.directSave && settings.directFolder ? `${settings.directFolder}/` : 'Downloads/';
  $('saveto').textContent = root + sub + ($('filename').value || '');
  $('saveto').title = $('saveto').textContent;
}

function applyRule() {
  rule = ruleFor(settings.siteRules, $('url').value.trim(), info.pageUrl || info.referrer);
  const n = (rule && rule.connections) || settings.connections;
  if (![...$('connections').options].some(o => Number(o.value) === n)) $('connections').add(new Option(connLabel(n), n));
  $('connections').value = n;
  updateSaveTo();
}

const connLabel = n => (n > 1 ? t('{n} connections', { n }) : t('1 connection'));
const YES = () => `<span class="ok">${t('Yes')}</span>`;
const NO = () => `<span class="err">${t('No')}</span>`;
// Shown until the download starts; the engine makes the final choice.
const streamExt = hasMap => (hasMap || settings.tsToMp4 !== false ? 'mp4' : 'ts');

function note(text) {
  $('note').hidden = !text;
  $('note').textContent = text || '';
}

function block(text) {
  blocked = true;
  note(text);
  $('start').disabled = $('later').disabled = true;
}

function options(sel, list) {
  sel.innerHTML = list.map(o => `<option value="${escapeHtml(o.value)}">${escapeHtml(o.label)}</option>`).join('');
}

// ---------------------------------------------------------------- live streams

let live = false;
function showLive(res) {
  live = !!(res && res.live);
  $('live-row').hidden = !live;
  $('start').textContent = t(live ? 'Start recording' : 'Start download');
  if (!live) return;
  $('subs-row').hidden = true; // not saved for live streams
  const back = res.dash ? res.window : res.duration;
  options($('live-from'), [{ value: 'now', label: t('Record from now') }].concat(back > 30
    ? [{ value: 'start', label: t('Include the last {time}', { time: formatDuration(back < 90 ? back : Math.round(back / 60) * 60) }) }] : []));
  // Everything since the beginning is still there: take it all unless told otherwise.
  if (res.fromStart && back > 30) $('live-from').value = 'start';
  options($('live-limit'), [{ value: '', label: t('Until I stop it') }]
    .concat([15, 30, 60, 90, 120, 180, 240, 360].map(m => ({ value: m, label: t('Stop after {time}', { time: m < 60 ? t('{n} minutes', { n: m }) : formatDuration(m * 60).replace(' 0m', '') }) }))));
  $('size').textContent = t('Live stream');
  $('resumable').textContent = t('Can be paused; the missed part is lost');
  note(t('Recording stops when the stream ends or you press "Stop and save".'));
}

// ---------------------------------------------------------------- streams

let subTracks = [];
function showSubs(tracks) {
  subTracks = tracks || [];
  $('subs-row').hidden = !subTracks.length;
  if (!subTracks.length) return;
  options($('subs'), [{ value: 'none', label: t('No subtitles') }]
    .concat(subTracks.map(t => ({ value: t.id, label: subtitleLabel(t) })))
    .concat(subTracks.length > 1 ? [{ value: 'all', label: t('All {n} subtitle tracks', { n: subTracks.length }) }] : []));
  const auto = pickSubtitles(subTracks, undefined, settings.subtitles !== false, navigator.language)[0];
  $('subs').value = auto ? auto.id : 'none';
}

function showHls(res) {
  type = 'hls';
  stream = { variants: res.variants || [], audio: res.audio || [], subtitles: res.subtitles || [] };
  options($('quality'), stream.variants.map((v, i) => ({
    value: String(i), label: (v.label || v.resolution || t('Stream')) + (v.codecs ? ` — ${v.codecs.split(',')[0]}` : '')
  })));
  $('quality-row').hidden = !stream.variants.length;
  $('size').textContent = t('Unknown (stream)');
  $('resumable').innerHTML = YES();
  onHlsQuality();
}

function hlsAudioFor(variant) {
  return stream.audio.filter(a => a.group === variant.audioGroup);
}

async function onHlsQuality() {
  const v = stream.variants[$('quality').value];
  if (!v) return;
  const tracks = hlsAudioFor(v);
  showSubs(stream.subtitles.filter(t => !v.subGroup || t.group === v.subGroup));
  if (tracks.length) {
    const def = tracks.findIndex(a => a.isDefault);
    options($('audio'), tracks.map((a, i) => ({ value: String(i), label: [a.name, a.lang].filter(Boolean).join(' · ') }))
      .concat([{ value: 'none', label: t('No audio (video only)') }]));
    $('audio').value = String(Math.max(0, def));
  }
  $('audio-row').hidden = !tracks.length;
  const res = await send({ cmd: 'probe', url: v.url, type: 'hls', referrer: info.referrer });
  if (res && !res.error && !res.master) {
    if (res.drm) return block(t('This stream is DRM protected and cannot be downloaded.'));
    setExt(streamExt(res.hasMap));
    $('size').textContent = [t('Unknown (stream)'), t('{n} segments', { n: res.segments }), res.duration ? formatDuration(res.duration) : ''].filter(Boolean).join(' · ');
    note(tracks.length ? t('Video and the selected audio track will be joined into one file.') : '');
    showLive(res);
  }
}

function dashExt() {
  const rep = stream.videos.find(r => r.id === $('quality').value) || stream.audios[0];
  return rep && /webm/i.test(rep.mimeType) ? 'webm' : stream.videos.length ? 'mp4' : 'm4a';
}

function showDash(res) {
  type = 'dash';
  stream = { videos: res.videos || [], audios: res.audios || [] };
  showSubs(res.subtitles || []);
  if (res.drm) return block(t('This stream is DRM protected and cannot be downloaded.'));
  options($('quality'), stream.videos.map(r => ({ value: r.id, label: r.label + (/webm/i.test(r.mimeType) ? ' (WebM)' : '') })));
  $('quality-row').hidden = !stream.videos.length;
  options($('audio'), stream.audios.map(r => ({ value: r.id, label: r.label }))
    .concat(stream.videos.length ? [{ value: 'none', label: t('No audio (video only)') }] : []));
  $('audio-row').hidden = !stream.audios.length;
  $('size').textContent = [t('Unknown (stream)'), res.duration ? formatDuration(res.duration) : ''].filter(Boolean).join(' · ');
  $('resumable').innerHTML = YES();
  setExt(dashExt());
  if (stream.videos.length && stream.audios.length) note(t('Video and the selected audio track will be joined into one file.'));
  showLive({ ...res, dash: true });
}

// ---------------------------------------------------------------- probe

async function probe() {
  const url = $('url').value.trim();
  if (!/^https?:\/\//i.test(url)) {
    $('size').textContent = '—';
    $('resumable').textContent = '—';
    return;
  }
  const seq = ++probeSeq;
  $('size').textContent = t('Checking…');
  $('resumable').textContent = '…';
  note('');
  $('login').hidden = true;
  applyRule();
  const res = await send({ cmd: 'probe', url, type: type === 'http' ? undefined : type, referrer: info.referrer });
  if (seq !== probeSeq) return;
  if (!res || res.error) {
    $('size').textContent = t('Unknown');
    $('resumable').textContent = '—';
    if (res && res.status === 401) {
      $('login').hidden = false;
      note(t('This server asks for a user name and password.'));
      if (!$('user').value) $('user').focus();
      return;
    }
    note(res ? t('Could not check the file: {error}. You can still try to download it.', { error: tx(res.error) }) : t('Could not check the file.'));
    return;
  }
  if (res.dash) return showDash(res);
  if (res.hls) {
    if (res.master) return showHls(res);
    type = 'hls';
    stream = null;
    $('quality-row').hidden = $('audio-row').hidden = $('subs-row').hidden = true;
    if (res.drm) return block(t('This stream is DRM protected and cannot be downloaded.'));
    $('size').textContent = [t('Unknown (stream)'), t('{n} segments', { n: res.segments })].join(' · ');
    $('resumable').innerHTML = YES();
    setExt(streamExt(res.hasMap));
    showLive(res);
    return;
  }
  type = 'http';
  stream = null;
  showLive(null);
  $('quality-row').hidden = $('audio-row').hidden = $('subs-row').hidden = true;
  info.size = res.size;
  info.mime = res.mime;
  $('size').textContent = res.size ? formatBytes(res.size) : t('Unknown');
  $('resumable').innerHTML = res.resumable ? YES() : NO();
  if (!nameEdited && !info.nameLocked) {
    setName(ensureExtension(res.filename || filenameFromUrl(res.finalUrl || url), res.mime));
  }
  if (/text\/html/.test(res.mime || '')) {
    note(t('The server returned a web page, not a file. The link may require you to log in or click through first.'));
  }
}

// ---------------------------------------------------------------- submit

function collect() {
  const url = $('url').value.trim();
  const out = {
    url,
    type,
    filename: $('filename').value.trim() || filenameFromUrl(url),
    nameLocked: true,
    category: $('category').value,
    connections: Number($('connections').value),
    description: $('description').value.trim(),
    referrer: info.referrer || '',
    pageUrl: info.pageUrl || info.referrer || '',
    size: type === 'http' ? info.size || null : null,
    mime: info.mime || '',
    checksum: type === 'http' ? $('checksum').value.trim() : ''
  };
  if (type === 'hls' && stream) {
    const v = stream.variants[$('quality').value];
    out.variantUrl = v ? v.url : null;
    const tracks = v ? hlsAudioFor(v) : [];
    if (tracks.length) out.audioUrl = $('audio').value === 'none' ? null : tracks[$('audio').value].url;
  } else if (type === 'dash' && stream) {
    out.videoRep = stream.videos.length ? $('quality').value : null;
    out.audioRep = stream.audios.length ? $('audio').value : 'none';
  }
  if (live && type !== 'http') Object.assign(out, { live: true, from: $('live-from').value, limitMin: Number($('live-limit').value) || null });
  else if (stream && subTracks.length && type !== 'http') out.subChoice = $('subs').value;
  return out;
}

async function submit(start) {
  if (blocked) return;
  const data = collect();
  if (!/^https?:\/\//i.test(data.url)) {
    note(t('Enter a valid http(s) URL.'));
    $('url').focus();
    return;
  }
  if (data.checksum && !parseChecksum(data.checksum)) {
    note(t('This does not look like a SHA-256, SHA-1 or MD5 checksum.'));
    $('checksum').focus();
    return;
  }
  $('start').disabled = $('later').disabled = true;
  const res = await send({ cmd: 'add', info: data, start });
  if (res && res.error) {
    note(tx(res.error));
    $('start').disabled = $('later').disabled = false;
    return;
  }
  window.close();
}

$('sign-in').addEventListener('click', async () => {
  const res = await send({ cmd: 'setLogin', host: $('url').value.trim(), user: $('user').value.trim(), password: $('password').value, remember: $('remember').checked });
  if (!res || res.error) return note(tx((res && res.error) || 'Error'));
  probe();
});

let urlTimer = null;
$('url').addEventListener('input', () => {
  clearTimeout(urlTimer);
  info.nameLocked = false;
  blocked = false;
  $('start').disabled = $('later').disabled = false;
  const v = $('url').value;
  type = /\.m3u8(\?|#|$)/i.test(v) ? 'hls' : /\.mpd(\?|#|$)/i.test(v) ? 'dash' : 'http';
  urlTimer = setTimeout(() => {
    if (!nameEdited) setName(filenameFromUrl($('url').value.trim()));
    probe();
  }, 500);
});
$('filename').addEventListener('input', () => { nameEdited = true; if (!catEdited) $('category').value = categoryFor($('filename').value); updateSaveTo(); });
$('category').addEventListener('change', () => { catEdited = true; updateSaveTo(); });
$('quality').addEventListener('change', () => { if (type === 'hls' && stream) onHlsQuality(); else if (type === 'dash' && stream) setExt(dashExt()); });
$('start').addEventListener('click', () => submit(true));
$('later').addEventListener('click', () => submit(false));
$('cancel').addEventListener('click', () => window.close());
document.addEventListener('keydown', e => {
  if (e.key === 'Escape') window.close();
  if (e.key !== 'Enter' || e.target.matches('select, button')) return;
  if (e.target.closest('#login')) $('sign-in').click();
  else submit(true);
});

(async () => {
  const data = token ? await chrome.storage.session.get('dlg_' + token) : {};
  info = (data && data['dlg_' + token]) || {};
  if (token) chrome.storage.session.remove('dlg_' + token);
  const s = await send({ cmd: 'getSettings' });
  settings = (s && s.settings) || {};

  $('title').innerHTML = `${icon('download')}<span>${t(info.url ? 'Download file info' : 'Add a download')}</span>`;
  document.title = t(info.url ? 'Download file info' : 'Add URL');
  $('category').innerHTML = CATEGORY_NAMES.map(c => `<option value="${c}">${t(c)}</option>`).join('');
  const conns = [1, 2, 4, 6, 8, 12, 16, 24, 32];
  if (!conns.includes(settings.connections)) conns.push(settings.connections);
  $('connections').innerHTML = conns.sort((a, b) => a - b).map(n => `<option value="${n}"${n === settings.connections ? ' selected' : ''}>${connLabel(n)}</option>`).join('');

  type = info.type || 'http';
  $('url').value = info.url || '';
  if (info.url) setName(info.filename || filenameFromUrl(info.url));
  applyRule();
  if (info.size) $('size').textContent = formatBytes(info.size);

  if (type === 'hls' && info.variants && info.variants.length) {
    showHls({ variants: info.variants.map(v => ({ ...v, label: v.label || [v.resolution && v.resolution.split('x')[1] + 'p', v.bandwidth && (v.bandwidth / 1e6).toFixed(2) + ' Mbps'].filter(Boolean).join(' · ') })), audio: info.audio || [], subtitles: info.subtitles || [] });
  } else if (type === 'dash' && info.videos) {
    showDash({ videos: info.videos, audios: info.audios || [], subtitles: info.subtitles || [], drm: info.drm, live: info.live, window: info.window });
  } else if (info.url) {
    probe();
  }
  if (!info.url) $('url').focus();
  else if (!blocked) $('start').focus();
})();
