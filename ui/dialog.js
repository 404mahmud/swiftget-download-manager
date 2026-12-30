import './lang.js';
import { t, tx } from '../lib/i18n.js';
import {
  CATEGORY_NAMES, categoryFor, filenameFromUrl, sanitizeFilename, ensureExtension, extOf,
  formatBytes, formatDuration, formatDate, statusText, send, escapeHtml
} from '../lib/util.js';
import { icon } from './icons.js';
import { pickSubtitles, subtitleLabel } from '../lib/subs.js';
import { ruleFor } from '../lib/rules.js';
import { parseChecksum } from '../lib/hash.js';
import { linksFromText } from '../lib/batch.js';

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

// ---------------------------------------------------------------- in the list already?

let double = null;
async function checkDouble() {
  const url = $('url').value.trim();
  const res = /^https?:/i.test(url) ? await send({ cmd: 'duplicate', url, filename: $('filename').value, size: type === 'http' ? info.size || null : null }) : null;
  if (url !== $('url').value.trim()) return;
  double = (res && res.rec) || null;
  $('dup').hidden = !double;
  startLabel();
  if (!double) return;
  const done = double.status === 'completed', date = formatDate(double.completedAt || double.createdAt);
  const gone = done && res.exists === false;
  $('dup-text').textContent = !done ? t('This file is already in your list: {status}.', { status: statusText(double) })
    : gone ? t('You downloaded this file on {date}, but it has been moved or deleted since.', { date })
    : t('You already downloaded this file on {date}.', { date });
  $('dup-go').hidden = gone || (done && !double.chromeDownloadId);
  $('dup-go').textContent = t(done ? 'Open file' : 'Continue that one');
}

$('dup-go').addEventListener('click', async () => {
  if (double.status === 'completed') chrome.downloads.open(double.chromeDownloadId);
  else {
    if (['paused', 'error', 'queued'].includes(double.status)) await send({ cmd: 'resume', id: double.id });
    await send({ cmd: 'openProgress', id: double.id });
  }
  window.close();
});

function startLabel() {
  const again = !!double && double.status === 'completed';
  $('start').textContent = t(live ? 'Start recording' : again ? 'Download again' : 'Start download');
}

// ---------------------------------------------------------------- mirrors

$('add-mirrors').addEventListener('click', () => {
  $('add-mirrors').hidden = true;
  $('mirrors-row').hidden = false;
  $('mirrors').focus();
});
function showMirrors() {
  const open = !!$('mirrors').value.trim() || $('add-mirrors').hidden;
  const on = type === 'http' && !soundOnly();
  $('add-mirrors').hidden = !on || open;
  $('mirrors-row').hidden = !on || !open;
}

// ---------------------------------------------------------------- sound only

const soundOnly = () => !$('what-row').hidden && $('what').value === 'sound';

// Which rows make sense, and the name's ending, for "Sound only" or not.
function showWhat() {
  const sound = soundOnly();
  showMirrors();
  if (type === 'http') {
    $('checksum').disabled = sound;
    $('size').textContent = info.size && !sound ? formatBytes(info.size) : t('Unknown');
  }
  const v = type === 'hls' && stream ? stream.variants[$('quality').value] : null;
  const apart = type === 'hls' ? !!v && hlsAudioFor(v).length > 0 : type === 'dash' && stream.audios.length > 0; // sound has its own address
  $('quality-row').hidden = !stream || !(stream.variants || stream.videos).length || (sound && apart);
  $('subs-row').hidden = live || !subTracks.length || sound || !stream;
  const none = [...$('audio').options].find(o => o.value === 'none');
  if (none) none.disabled = sound;
  if (sound && $('audio').value === 'none') $('audio').selectedIndex = 0;
  setExt(sound ? (type === 'dash' && apart && /webm/i.test((stream.audios.find(r => r.id === $('audio').value) || {}).mimeType) ? 'webm' : 'm4a') : fullExt);
  if (sound) note(type === 'http' || apart ? t('Only the sound is downloaded.') : t('The picture is downloaded too, because the sound is inside it, but only the sound is saved.'));
  else note(joins() ? t('Video and the selected audio track will be joined into one file.') : '');
}

let fullExt = 'mp4';        // ending when picture and sound are saved
function joins() {
  if (!stream) return false;
  if (type === 'dash') return stream.videos.length > 0 && stream.audios.length > 0;
  const v = stream.variants[$('quality').value];
  return !!v && hlsAudioFor(v).length > 0;
}
function offerSound(on, ext) {
  $('what-row').hidden = !on;
  if (ext) fullExt = ext;
  showMirrors();
  if (on) showWhat();
}
$('what').addEventListener('change', showWhat);
$('audio').addEventListener('change', () => { if (soundOnly()) showWhat(); });

// ---------------------------------------------------------------- live streams

let live = false;
function showLive(res) {
  live = !!(res && res.live);
  $('live-row').hidden = !live;
  startLabel();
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
  liveNote();
}
const liveNote = () => note(t('Recording stops when the stream ends or you press "Stop and save".'));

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
    $('size').textContent = [t('Unknown (stream)'), t('{n} segments', { n: res.segments }), res.duration ? formatDuration(res.duration) : ''].filter(Boolean).join(' · ');
    showLive(res);
    offerSound(true, streamExt(res.hasMap));
    if (live) liveNote();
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
  showLive({ ...res, dash: true });
  offerSound(stream.videos.length > 0, dashExt());
  if (!stream.videos.length) setExt(dashExt());
  if (live) liveNote();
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
  checkDouble();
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
    showLive(res);
    offerSound(true, streamExt(res.hasMap));
    if (live) liveNote();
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
  // The index of an MP4 file says where its sound is, so the picture need not be fetched.
  const ext = extOf($('filename').value);
  const isMp4 = /^(video\/(mp4|quicktime|x-m4v)|application\/mp4)/i.test(res.mime || '') || ['mp4', 'm4v', 'mov'].includes(ext);
  $('what').value = 'all';
  offerSound(isMp4 && !!res.resumable, ext || 'mp4');
  if (info.size) checkDouble();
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
    checksum: type === 'http' ? $('checksum').value.trim() : '',
    mirrors: type === 'http' && !$('mirrors-row').hidden ? linksFromText($('mirrors').value, 10).urls : []
  };
  if (soundOnly()) {
    out.sound = true;
    out.category = catEdited ? out.category : 'Music';
    if (type === 'http') Object.assign(out, { type: 'mp4', size: null, checksum: '', mirrors: [] });
  }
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
  else if (stream && subTracks.length && type !== 'http' && !soundOnly()) out.subChoice = $('subs').value;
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
$('quality').addEventListener('change', () => { if (type === 'hls' && stream) onHlsQuality(); else if (type === 'dash' && stream) { fullExt = dashExt(); showWhat(); } });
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
  checkDouble();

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
