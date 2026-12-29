// Rules per website: folder, number of connections and speed limit.
import { hostMatches, sanitizeFilename } from './util.js';

/** "Work\\2026/ Reports" -> "Work/2026/Reports"; never leaves the download folder. */
export function cleanFolder(text) {
  return String(text || '').split(/[\\/]+/).map(s => s.trim())
    .filter(s => s && !/^\.+$/.test(s)).map(s => sanitizeFilename(s, '')).filter(Boolean).join('/');
}

export function cleanRules(list) {
  const num = (v, max) => { const n = Math.round(Number(v)); return n > 0 ? Math.min(n, max) : 0; };
  return (Array.isArray(list) ? list : []).map(r => ({
    site: String((r && r.site) || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/[/:?#].*$/, '').replace(/^\*\./, ''),
    folder: cleanFolder(r && r.folder),
    connections: num(r && r.connections, 32),
    speedKB: num(r && r.speedKB, 1e9)
  })).filter(r => /^[^\s,;]+$/.test(r.site));
}

/** The rule for a download: matched by the file's address, else by the page it came from. */
export function ruleFor(rules, url, page) {
  for (const u of [url, page]) {
    if (!u) continue;
    const hit = (rules || []).filter(r => hostMatches(u, r.site)).sort((a, b) => b.site.length - a.site.length)[0];
    if (hit) return hit;
  }
  return null;
}
