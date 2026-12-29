// Every text the user can see has a translation in every language, with the same {placeholders}.
import fs from 'node:fs';
import path from 'node:path';
import { bn } from '../lib/lang/bn.js';
import { setLanguage, t, tx } from '../lib/i18n.js';

const root = process.argv[2] || '.';
const read = f => fs.readFileSync(path.join(root, f), 'utf8').replace(/\r\n/g, '\n');
let failures = 0;
const check = (n, ok, x = '') => { console.log(`${ok ? 'PASS' : 'FAIL'} ${n} ${x}`); if (!ok) failures++; };
const keys = new Map();
const unquote = s => s.replace(/\\(['"\\])/g, '$1');
const add = (k, f) => { k = k.trim().replace(/\s+/g, ' '); if (/[A-Za-z]{2}/.test(k)) keys.set(k, f); };
const STR = `'((?:[^'\\\\\\n]|\\\\.)*)'`;

// Fixed text in the pages.
const entity = s => s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ');
const SKIP = /^(https?:|example\.com|files\.example|SwiftGet$|Experimented by|\[)/;
for (const f of fs.readdirSync(root).filter(x => x.endsWith('.html') && x !== 'offscreen.html')) {
  const html = read(f).replace(/<(style|script|svg)[\s\S]*?<\/\1>/g, '').replace(/<!DOCTYPE[^>]*>/, '');
  const mine = html.replace(/<button data-act[^>]*>[^<]*<\/button>/g, m => m.replace(/>[^<]*</, '><')); // labels come from TOOLBAR
  for (const m of mine.matchAll(/>([^<]+)</g)) if (!SKIP.test(entity(m[1]).trim())) add(entity(m[1]), f);
  for (const m of mine.matchAll(/ (?:title|placeholder|aria-label)="([^"]+)"/g)) if (!SKIP.test(m[1])) add(entity(m[1]), f);
}
// t('...') in the code, also as t(cond ? 'a' : 'b'); label tables; messages of errors.
const code = [...fs.readdirSync(root), ...fs.readdirSync(path.join(root, 'ui')).map(x => 'ui/' + x), ...fs.readdirSync(path.join(root, 'lib')).map(x => 'lib/' + x)].filter(f => f.endsWith('.js'));
for (const f of code) {
  const src = read(f);
  for (const m of src.matchAll(/\btx?\(((?:[^()'`]|'(?:[^'\\\n]|\\.)*')*)/g)) for (const s of m[1].split(', {')[0].matchAll(new RegExp(STR, 'g'))) if (!/^(error|http|now|saving)$/.test(s[1])) add(unquote(s[1]), f);
  for (const m of src.matchAll(new RegExp(`(?:Error|fatal|\\bfail|failRecord\\(rec,|why:|log)\\(? ?${STR}`, 'g'))) add(unquote(m[1]), f);
}
const pick = (f, re) => { for (const m of read(f).matchAll(re)) add(unquote(m[1]), f); };
pick('ui/manager.js', /^ {2}\w+: \['\w+', '([^']+)'\]/gm);
pick('ui/manager.js', /(?:grp|label): '([^']+)'/g);
pick('ui/manager.js', /\['\w+', '([A-Z][^']+)', '\w+', /g);
pick('ui/manager.js', /\['(Cancel|Remove|Delete|Save|Close|Continue)'/g);
pick('background.js', /\['sg-\w+', '([^']+)'/g);
pick('lib/util.js', /^ {2}\w+: '([A-Z][a-z]+…?)',?$/gm);
pick('offscreen.js', /(?:endReason \|\||end\(|finish\() ?'([^']+)'/g);
pick('lib/mp4.js', /msg = '([^']+)'/g);
for (const c of ['Failed to fetch', 'Timed out', 'Aborted', 'General', 'Compressed', 'Documents', 'Music', 'Video', 'Programs', 'Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']) add(c, 'names');

// Never shown to the user: programming errors and notes for the console.
const INTERNAL = /^(File not open|Unknown op|Unexpected (nested master )?playlist|unknown command|Unknown command|readonly$|readwrite$|Remove \{n\} downloads$)|\bt\($/;
const missing = [...keys].filter(([k]) => !INTERNAL.test(k) && !bn[k] && !(k.endsWith(':') && bn[`${k} {error}`]));
check('Bengali: every text translated', !missing.length, `${keys.size} texts`);
for (const [k, f] of missing) console.log(`  missing (${f}): ${k}`);
const holes = s => (s.match(/\{\w+\}/g) || []).sort().join();
const wrong = Object.entries(bn).filter(([k, v]) => holes(k) !== holes(v));
check('Bengali: placeholders match', !wrong.length, wrong.map(x => x[0]).join(' | '));

setLanguage('bn');
check('texts with values', t('{n} links', { n: 5 }) === bn['{n} links'].replace('{n}', 5));
check('messages put together elsewhere', tx('Server responded 404 Not Found') !== 'Server responded 404 Not Found' && tx('Server responded 404 Not Found').includes('404'), tx('Server responded 404 Not Found'));
check('nested messages', !/[a-z]{4}/.test(tx('Segment 3/9: Connection closed early')), tx('Segment 3/9: Connection closed early'));
check('unknown text stays', tx('something else') === 'something else');
setLanguage('auto', 'bn-BD'); check('follows the browser', t('Cancel') === bn.Cancel);
setLanguage('auto', 'de-DE'); check('other browsers: English', t('Cancel') === 'Cancel');
setLanguage('en', 'bn'); check('chosen language wins', t('Cancel') === 'Cancel');
console.log(failures ? `${failures} FAILED` : 'ALL PASSED');
process.exit(failures ? 1 : 0);
