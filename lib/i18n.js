// Translations. The English text itself is the key, so untranslated text simply stays
// English. A language is one file in lib/lang/ plus a line in LANGS and LANGUAGES.
import { bn } from './lang/bn.js';

const LANGS = { bn };
export const LANGUAGES = [['en', 'English'], ['bn', 'বাংলা']];

let dict = null;
let templates = [];
let code = 'en';

/** pref: a language code, or 'auto' to follow the browser. */
export function setLanguage(pref, browser = (globalThis.navigator && navigator.language) || 'en') {
  const want = !pref || pref === 'auto' ? browser.toLowerCase().split('-')[0] : pref;
  code = LANGS[want] ? want : 'en';
  dict = LANGS[code] || null;
  templates = [];
  for (const [key, value] of Object.entries(dict || {})) {
    if (!/\{\w+\}/.test(key) || key.replace(/\{\w+\}/g, '').trim().length < 5) continue;
    const names = [];
    const source = key.split(/(\{\w+\})/).map(part => {
      const m = /^\{(\w+)\}$/.exec(part);
      if (!m) return part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      names.push(m[1]);
      return '(.+?)';
    }).join('');
    templates.push({ re: new RegExp(`^${source}$`, 's'), names, value, weight: key.length });
  }
  templates.sort((a, b) => b.weight - a.weight);
}

export const language = () => code;

const fill = (text, vars) => (vars ? text.replace(/\{(\w+)\}/g, (m, k) => (vars[k] === undefined ? m : vars[k])) : text);

/** t('Remove {n} downloads', { n: 3 }) */
export function t(text, vars) {
  return fill((dict && dict[text]) || text, vars);
}

/** Translates text that was put together elsewhere (engine errors, the detection log). */
export function tx(text) {
  if (!dict || !text) return text;
  if (dict[text]) return dict[text];
  for (const { re, names, value } of templates) {
    const m = re.exec(text);
    if (m) return fill(value, Object.fromEntries(names.map((n, i) => [n, tx(m[i + 1])])));
  }
  return text;
}

/** Translates the fixed text of a page: text nodes, titles, placeholders and labels. */
export function translateDom(root) {
  if (!dict) return;
  const swap = s => {
    const key = s.trim().replace(/\s+/g, ' ');
    return key && dict[key] ? s.replace(/^(\s*)[\s\S]*?(\s*)$/, (m, a, b) => a + dict[key] + b) : s;
  };
  const doc = root.ownerDocument || root;
  const walk = doc.createTreeWalker(root, 4 /* text */);
  for (let n = walk.nextNode(); n; n = walk.nextNode()) {
    if (!/^(SCRIPT|STYLE|TEXTAREA)$/.test(n.parentNode.nodeName)) n.data = swap(n.data);
  }
  for (const el of root.querySelectorAll('[title],[placeholder],[aria-label]')) {
    for (const a of ['title', 'placeholder', 'aria-label']) {
      if (el.hasAttribute(a)) el.setAttribute(a, swap(el.getAttribute(a)));
    }
  }
}
