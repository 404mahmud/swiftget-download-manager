import './lang.js';
import { t } from '../lib/i18n.js';
import { linksFromText } from '../lib/batch.js';
import { send, escapeHtml } from '../lib/util.js';

const $ = x => document.getElementById(x);
const LIMIT = 1000;
const SHOWN = 200;
let urls = [];

function refresh() {
  const res = linksFromText($('text').value, LIMIT);
  urls = res.urls;
  $('list').innerHTML = urls.slice(0, SHOWN).map(u => `<li>${escapeHtml(u)}</li>`).join('');
  $('count').textContent = !urls.length ? ''
    : res.full ? t('Only the first {n} links are used', { n: LIMIT })
    : urls.length > SHOWN ? t('{n} links, the first {s} are shown', { n: urls.length, s: SHOWN }) : t('{n} links', { n: urls.length });
  $('go').disabled = !urls.length;
}

const typeOf = u => (/\.m3u8(\?|#|$)/i.test(u) ? 'hls' : /\.mpd(\?|#|$)/i.test(u) ? 'dash' : undefined);

$('text').addEventListener('input', refresh);
$('cancel').addEventListener('click', () => window.close());
$('go').addEventListener('click', async () => {
  $('go').disabled = true;
  await send({ cmd: 'addMany', items: urls.map(url => ({ url, type: typeOf(url) })), start: !$('later').checked });
  window.close();
});
document.addEventListener('keydown', e => { if (e.key === 'Escape') window.close(); });
$('text').focus();
