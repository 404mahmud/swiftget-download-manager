// Backup file: settings and the download list, without file contents or passwords.
import { DEFAULT_SETTINGS, CATEGORY_NAMES, categoryFor, sanitizeFilename } from './util.js';
import { cleanRules, cleanFolder } from './rules.js';

const STREAM_KEYS = ['variantUrl', 'audioUrl', 'videoRep', 'audioRep', 'subChoice', 'live', 'from', 'limitMin', 'sound'];
// The chosen folder is a permission of this browser profile; it cannot be moved.
const LOCAL_ONLY = ['directSave', 'directFolder'];

const streamChoices = o => Object.fromEntries(STREAM_KEYS.filter(k => o && ['string', 'number', 'boolean'].includes(typeof o[k])).map(k => [k, o[k]]));

export function makeBackup(settings, downloads) {
  const keep = { ...settings };
  for (const k of LOCAL_ONLY) delete keep[k];
  return {
    app: 'SwiftGet', format: 1, created: new Date().toISOString(), settings: keep,
    downloads: [...downloads].map(r => ({
      id: r.id, url: r.url, referrer: r.referrer, pageUrl: r.pageUrl, type: r.type, filename: r.filename, category: r.category,
      folder: r.folder, size: r.size, mime: r.mime, connections: r.connections, description: r.description, status: r.status, order: r.order, mirrors: r.mirrors,
      createdAt: r.createdAt, completedAt: r.completedAt, localPath: r.localPath, check: r.check, expected: r.expected,
      stream: r.hls && streamChoices(r.hls)
    }))
  };
}

/** Checks a backup file's text. Returns { settings, downloads } with only what is safe to use. */
export function readBackup(text) {
  let data;
  try { data = JSON.parse(text); } catch { throw new Error('This is not a SwiftGet backup file'); }
  if (!data || data.app !== 'SwiftGet' || typeof data.settings !== 'object') throw new Error('This is not a SwiftGet backup file');
  if (data.format > 1) throw new Error('This backup was made by a newer version of SwiftGet. Update first.');
  const settings = {};
  for (const [k, def] of Object.entries(DEFAULT_SETTINGS)) {
    const v = (data.settings || {})[k];
    if (LOCAL_ONLY.includes(k) || typeof v !== typeof def || Array.isArray(v) !== Array.isArray(def)) continue;
    settings[k] = k === 'siteRules' ? cleanRules(v) : v;
  }
  const web = u => (/^https?:\/\//i.test(u || '') ? String(u) : '');
  const str = (v, n = 1000) => (typeof v === 'string' ? v.slice(0, n) : '');
  const num = v => (Number.isFinite(v) && v >= 0 ? v : null);
  const downloads = (Array.isArray(data.downloads) ? data.downloads : []).filter(r => r && web(r.url)).map(r => {
    const filename = sanitizeFilename(str(r.filename) || 'download');
    return {
      id: /^[a-z0-9]{6,40}$/.test(r.id) ? r.id : null, url: web(r.url), referrer: web(r.referrer), pageUrl: web(r.pageUrl),
      type: ['hls', 'dash', 'mp4'].includes(r.type) ? r.type : 'http', filename,
      category: CATEGORY_NAMES.includes(r.category) ? r.category : categoryFor(filename), folder: cleanFolder(str(r.folder)),
      size: num(r.size), mime: str(r.mime, 100), connections: num(r.connections), description: str(r.description),
      order: num(r.order), mirrors: (Array.isArray(r.mirrors) ? r.mirrors : []).map(web).filter(Boolean),
      completed: r.status === 'completed', queued: r.status === 'queued',
      createdAt: num(r.createdAt), completedAt: num(r.completedAt), localPath: str(r.localPath),
      check: r.check && typeof r.check === 'object' ? { algo: str(r.check.algo, 10), hex: str(r.check.hex, 64), ok: typeof r.check.ok === 'boolean' ? r.check.ok : null } : undefined,
      expected: str(r.expected, 200), stream: streamChoices(r.stream)
    };
  });
  return { settings, downloads };
}
