import './lang.js';
import { t } from '../lib/i18n.js';
import { linksFromText } from '../lib/batch.js';
import { send, escapeHtml } from '../lib/util.js';

const $ = x => document.getElementById(x);
const LIMIT = 1000;
const SHOWN = 200;
let urls = [];
let known = new Set();      // in the download list already
let asked = 0;

const chosen = () => ($('skip').checked ? urls.filter(u => !known.has(u)) : urls);

async function refresh() {
  const res = linksFromText($('text').value, LIMIT);
  urls = res.urls;
  const mine = ++asked;
  const reply = urls.length ? await send({ cmd: 'known', urls }) : null;
  if (mine !== asked) return;
  known = new Set((reply && reply.urls) || []);
  const skipped = urls.length - chosen().length;
  $('list').innerHTML = urls.slice(0, SHOWN).map(u => `<li${$('skip').checked && known.has(u) ? ' class="old"' : ''}>${escapeHtml(u)}</li>`).join('');
  $('count').textContent = !urls.length ? ''
    : res.full ? t('Only the first {n} links are used', { n: LIMIT })
    : urls.length > SHOWN ? t('{n} links, the first {s} are shown', { n: urls.length, s: SHOWN }) : t('{n} links', { n: urls.length });
  if (skipped) $('count').textContent += ` · ${t('{n} skipped', { n: skipped })}`;
  $('go').disabled = !chosen().length;
}

const typeOf = u => (/\.m3u8(\?|#|$)/i.test(u) ? 'hls' : /\.mpd(\?|#|$)/i.test(u) ? 'dash' : undefined);

$('text').addEventListener('input', refresh);
$('skip').addEventListener('change', refresh);
$('cancel').addEventListener('click', () => window.close());
$('go').addEventListener('click', async () => {
  $('go').disabled = true;
  await send({ cmd: 'addMany', items: chosen().map(url => ({ url, type: typeOf(url) })), start: !$('later').checked });
  window.close();
});
document.addEventListener('keydown', e => { if (e.key === 'Escape') window.close(); });
$('text').focus();
