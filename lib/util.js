// Shared helpers used by the service worker, the engine and the UI pages.
import { t, language } from './i18n.js';

export const CATEGORIES = {
  Compressed: ['zip', 'rar', '7z', 'tar', 'gz', 'tgz', 'bz2', 'xz', 'arj', 'lzh', 'z', 'gzip', 'sit', 'sitx', 'sea', 'ace', 'cab', 'zst'],
  Documents: ['pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'pps', 'ppsx', 'txt', 'rtf', 'odt', 'ods', 'odp', 'epub', 'csv', 'mobi', 'djvu'],
  Music: ['mp3', 'wav', 'wma', 'aac', 'm4a', 'flac', 'ogg', 'oga', 'opus', 'aif', 'aiff', 'ra', 'mpa', 'mid', 'midi'],
  Video: ['mp4', 'mkv', 'avi', 'mov', 'wmv', 'flv', 'webm', 'm4v', '3gp', 'mpg', 'mpeg', 'mpe', 'ogv', 'rm', 'rmvb', 'asf', 'qt', 'ts', 'm2ts', 'vob'],
  Programs: ['exe', 'msi', 'msu', 'apk', 'xapk', 'dmg', 'pkg', 'deb', 'rpm', 'iso', 'img', 'bin', 'appimage', 'jar']
};

export const CATEGORY_NAMES = ['General', 'Compressed', 'Documents', 'Music', 'Video', 'Programs'];

export const DEFAULT_SETTINGS = {
  capture: true,
  fileTypes: '3GP 7Z AAC ACE AIF APK ARJ ASF AVI BIN BZ2 DEB DMG EXE FLAC FLV GZ GZIP IMG ISO JAR LZH M4A M4V MKV MOV MP3 MP4 MPA MPE MPEG MPG MSI MSU OGG OGV OPUS PDF PKG PPS PPT PPTX QT R0* R1* RA RAR RM RMVB RPM SEA SIT SITX TAR TGZ TIF TIFF WAV WEBM WMA WMV XZ Z ZIP ZST',
  minSizeKB: 0,
  excludedSites: '',
  showDialog: true,
  showProgress: true,
  showComplete: true,
  notify: true,
  categoryFolders: true,
  directSave: false,
  directFolder: '',
  connections: 8,
  maxActive: 4,
  speedLimitKB: 0,
  speedSched: false,
  speedFrom: '09:00',
  speedTo: '18:00',
  speedSchedKB: 500,
  retries: 5,
  retryLater: true,
  warnDuplicates: true,
  notifyAll: false,
  soundAll: false,
  checkUpdates: true,
  grabber: true,
  grabberButton: true,
  grabberMinKB: 300,
  sniffPerPage: 40,
  sniffMaxKB: 2048,
  subtitles: true,
  subFormat: 'srt',
  schedule: false,
  schedStart: '23:00',
  schedStopOn: true,
  schedStop: '07:00',
  schedDays: [0, 1, 2, 3, 4, 5, 6],
  schedAwake: true,
  tsToMp4: true,
  hashFiles: false,
  siteRules: [],
  language: 'auto'
};

export function extOf(name) {
  if (!name) return '';
  const clean = String(name).split(/[?#]/)[0];
  const base = clean.substring(clean.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.substring(dot + 1).toLowerCase() : '';
}

export function categoryFor(name) {
  const ext = extOf(name);
  for (const [cat, list] of Object.entries(CATEGORIES)) {
    if (list.includes(ext)) return cat;
  }
  return 'General';
}

const RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;

export function sanitizeFilename(name, fallback = 'download') {
  let n = String(name || '').replace(/[\u0000-\u001f\u007f]/g, '');
  n = n.replace(/[\\/:*?"<>|~]/g, '_').replace(/\s+/g, ' ').trim();
  n = n.replace(/^[.\s]+|[.\s]+$/g, '');
  if (!n) n = fallback;
  if (RESERVED.test(n)) n = '_' + n;
  if (n.length > 180) {
    const ext = extOf(n);
    const keep = ext ? 180 - ext.length - 1 : 180;
    n = n.substring(0, keep) + (ext ? '.' + ext : '');
  }
  return n;
}

export function filenameFromUrl(url) {
  try {
    const u = new URL(url);
    let last = u.pathname.split('/').filter(Boolean).pop() || '';
    try { last = decodeURIComponent(last); } catch { /* keep raw */ }
    return last || u.hostname;
  } catch {
    return 'download';
  }
}

export function parseContentDisposition(header) {
  if (!header) return null;
  const star = /filename\*\s*=\s*([^;]+)/i.exec(header);
  if (star) {
    let v = star[1].trim().replace(/^"|"$/g, '');
    const m = /^([\w-]+)'[^']*'(.*)$/.exec(v);
    if (m) v = m[2];
    try { return decodeURIComponent(v); } catch { return v; }
  }
  const plain = /filename\s*=\s*("((?:\\.|[^"\\])*)"|[^;]+)/i.exec(header);
  if (plain) {
    let v = plain[2] !== undefined ? plain[2].replace(/\\(.)/g, '$1') : plain[1].trim();
    // Many servers send raw UTF-8 bytes decoded as latin1.
    try {
      if (/[\u0080-\u00ff]/.test(v)) v = decodeURIComponent(escape(v));
    } catch { /* keep */ }
    return v;
  }
  return null;
}

const MIME_EXT = {
  'application/pdf': 'pdf', 'application/zip': 'zip', 'application/x-zip-compressed': 'zip',
  'application/x-rar-compressed': 'rar', 'application/vnd.rar': 'rar', 'application/x-7z-compressed': '7z',
  'application/gzip': 'gz', 'application/x-msdownload': 'exe', 'application/x-msi': 'msi',
  'application/vnd.android.package-archive': 'apk', 'application/x-iso9660-image': 'iso',
  'video/mp4': 'mp4', 'video/webm': 'webm', 'video/x-matroska': 'mkv', 'video/quicktime': 'mov',
  'video/x-flv': 'flv', 'video/mp2t': 'ts', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/ogg': 'ogg',
  'audio/wav': 'wav', 'audio/webm': 'weba', 'audio/flac': 'flac', 'image/jpeg': 'jpg', 'image/png': 'png',
  'image/gif': 'gif', 'image/webp': 'webp'
};

export function extForMime(mime) {
  if (!mime) return '';
  return MIME_EXT[mime.split(';')[0].trim().toLowerCase()] || '';
}

export function ensureExtension(name, mime) {
  if (extOf(name)) return name;
  const e = extForMime(mime);
  return e ? `${name}.${e}` : name;
}

export function fileTypePatterns(text) {
  return String(text || '')
    .split(/[\s,;]+/)
    .map(s => s.trim().toLowerCase().replace(/^\./, ''))
    .filter(Boolean)
    .map(p => new RegExp('^' + p.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$'));
}

export function matchesFileTypes(name, patterns) {
  const ext = extOf(name);
  if (!ext) return false;
  return patterns.some(re => re.test(ext));
}

export function hostMatches(url, listText) {
  let host;
  try { host = new URL(url).hostname.toLowerCase(); } catch { return false; }
  return String(listText || '')
    .split(/[\s,;]+/)
    .map(s => s.trim().toLowerCase().replace(/^\*\./, ''))
    .filter(Boolean)
    .some(d => host === d || host.endsWith('.' + d));
}

export function formatBytes(n, digits = 2) {
  if (n === null || n === undefined || isNaN(n)) return '—';
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024, i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(v >= 100 ? 1 : digits)} ${units[i]}`;
}

export function formatSpeed(bps) {
  if (!bps) return '';
  return formatBytes(bps) + '/s';
}

export function formatDuration(sec) {
  if (sec === null || sec === undefined || !isFinite(sec) || sec < 0) return '';
  sec = Math.round(sec);
  const d = Math.floor(sec / 86400), h = Math.floor((sec % 86400) / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  if (d) return t('{d}d {h}h', { d, h });
  if (h) return t('{h}h {m}m', { h, m });
  if (m) return t('{m}m {s}s', { m, s });
  return t('{s}s', { s });
}

export function formatTime(ts) {
  return new Date(ts).toLocaleTimeString(language() === 'en' ? undefined : language(), { hour: '2-digit', minute: '2-digit' });
}

export function formatDate(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const lang = language() === 'en' ? undefined : language();
  return d.toLocaleDateString(lang, { month: 'short', day: 'numeric' }) + ' ' +
    formatTime(ts);
}

export function progressOf(rec) {
  if (rec.status === 'completed') return 1;
  if (isLive(rec)) return null; // no known end
  if (rec.hls && rec.hls.total) return rec.hls.done / rec.hls.total;
  if (rec.size) return Math.min(1, rec.downloaded / rec.size);
  return null;
}

export const STATUS_LABEL = {
  queued: 'Queued',
  waiting: 'Waiting',
  connecting: 'Connecting…',
  downloading: 'Downloading',
  paused: 'Paused',
  saving: 'Saving…',
  completed: 'Complete',
  error: 'Error'
};

export function isLive(rec) {
  return !!(rec.hls && rec.hls.live);
}

/** A live stream being recorded right now. */
export function isRecording(rec) {
  return isLive(rec) && (rec.status === 'connecting' || rec.status === 'downloading');
}

/** A stopped recording with something in it that can still be saved. */
export function canSaveRecording(rec) {
  return isLive(rec) && rec.hls.done > 0 && ['paused', 'error', 'queued'].includes(rec.status);
}

export function statusText(rec) {
  if (isLive(rec) && rec.hls.done > 0 && ['downloading', 'paused', 'queued', 'error'].includes(rec.status)) {
    const time = formatDuration(rec.hls.seconds);
    return rec.status === 'downloading' ? t('Recording {time}', { time }) : `${t(STATUS_LABEL[rec.status])} · ${t('{time} recorded', { time })}`;
  }
  const p = progressOf(rec);
  if (rec.checking && isActive(rec)) return t('Checking the file…');
  if (rec.status === 'completed' && rec.check && rec.check.ok === false) return t('Checksum differs');
  if (rec.status === 'saving' && rec.handoff) return p !== null && p > 0 ? t('In Chrome {p}%', { p: (p * 100).toFixed(1) }) : t('Downloading in Chrome');
  if (rec.status === 'error' && rec.retryAt) return t('Tries again at {time}', { time: formatTime(rec.retryAt) });
  if (rec.status === 'downloading' && p !== null) return `${(p * 100).toFixed(1)}%`;
  if ((rec.status === 'paused' || rec.status === 'error') && p !== null && p > 0 && p < 1) {
    return `${t(STATUS_LABEL[rec.status])} ${(p * 100).toFixed(1)}%`;
  }
  return t(STATUS_LABEL[rec.status] || rec.status);
}

export const ACTIVE_STATES = ['connecting', 'downloading', 'saving'];

export function isActive(rec) {
  return ACTIVE_STATES.includes(rec.status);
}

export function send(msg) {
  return chrome.runtime.sendMessage(msg).catch(() => undefined);
}

export function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
