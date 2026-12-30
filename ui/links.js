import './lang.js';
import { t, tx } from '../lib/i18n.js';
import {
  extOf, categoryFor, fileTypePatterns, matchesFileTypes, filenameFromUrl, send, escapeHtml
} from '../lib/util.js';

const $ = x => document.getElementById(x);
const token = new URLSearchParams(location.search).get('t');
const IMG = ['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'svg', 'avif'];
let links = [];
let referrer = '';
let patterns = [];
const checked = new Set();
let known = new Set();      // in the download list already

const chosen = () => [...checked].filter(u => !($('skip').checked && known.has(u)));

function visible() {
  const q = $('filter').value.trim().toLowerCase();
  const t = $('type').value;
  return links.filter(l => {
    if ($('skip').checked && known.has(l.url)) return false;
    if (q && !(l.url + ' ' + l.text).toLowerCase().includes(q)) return false;
    const name = filenameFromUrl(l.url);
    if (t === 'files') return matchesFileTypes(name, patterns);
    if (t === 'images') return IMG.includes(extOf(name));
    if (t !== 'all') return categoryFor(name) === t;
    return true;
  });
}

function render() {
  const rows = visible();
  $('rows').innerHTML = rows.map(l => `<tr>
    <td><input type="checkbox" data-url="${escapeHtml(l.url)}"${checked.has(l.url) ? ' checked' : ''}></td>
    <td title="${escapeHtml(l.text)}">${escapeHtml(l.text || '—')}</td>
    <td title="${escapeHtml(l.url)}">${escapeHtml(l.url)}</td>
    <td class="ext">${escapeHtml(extOf(filenameFromUrl(l.url)).toUpperCase())}</td></tr>`).join('');
  $('all').checked = rows.length > 0 && rows.every(l => checked.has(l.url));
  $('count').textContent = t('{n} links shown · {s} selected', { n: rows.length, s: chosen().length });
}

$('rows').addEventListener('change', e => {
  const u = e.target.dataset.url;
  if (!u) return;
  e.target.checked ? checked.add(u) : checked.delete(u);
  render();
});
$('all').addEventListener('change', e => {
  for (const l of visible()) e.target.checked ? checked.add(l.url) : checked.delete(l.url);
  render();
});
$('filter').addEventListener('input', render);
$('type').addEventListener('change', render);
$('skip').addEventListener('change', render);
$('cancel').addEventListener('click', () => window.close());
$('go').addEventListener('click', async () => {
  if (!chosen().length) return;
  const items = chosen().map(url => ({ url, referrer, pageUrl: referrer }));
  await send({ cmd: 'addMany', items, start: !$('later').checked });
  window.close();
});

(async () => {
  const key = 'links_' + token;
  const data = (await chrome.storage.session.get(key))[key] || { links: [] };
  chrome.storage.session.remove(key);
  links = data.links;
  referrer = data.referrer || '';
  document.title = `${t('Download all links')} — ${data.title || ''}`;
  const s = await send({ cmd: 'getSettings' });
  patterns = fileTypePatterns(s && s.settings ? s.settings.fileTypes : '');
  known = new Set(((await send({ cmd: 'known', urls: links.map(l => l.url) })) || {}).urls);
  if (!visible().length) $('type').value = 'all';
  for (const l of visible()) if ($('type').value === 'files') checked.add(l.url);
  render();
})();
