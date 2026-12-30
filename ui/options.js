import './lang.js';
import { t, tx } from '../lib/i18n.js';
import { LANGUAGES } from '../lib/i18n.js';
import { DEFAULT_SETTINGS, send } from '../lib/util.js';
import { DAY_NAMES, describeSchedule } from '../lib/schedule.js';
import { getHandle, setHandle, folderPermission } from '../lib/idb.js';

const fields = [...document.querySelectorAll('[data-k]')];

const dayBoxes = [1, 2, 3, 4, 5, 6, 0].map(d => {
  const label = document.createElement('label');
  const box = Object.assign(document.createElement('input'), { type: 'checkbox', value: d });
  box.addEventListener('change', () => save(read()));
  label.append(box, t(DAY_NAMES[d]));
  document.getElementById('sched-days').append(label);
  return box;
});

document.querySelector('[data-k=language]').append(...LANGUAGES.map(([code, name]) => new Option(name, code)));

function fill(s) {
  for (const b of dayBoxes) b.checked = (s.schedDays || []).includes(Number(b.value));
  const text = describeSchedule(s);
  document.getElementById('sched-state').textContent = text && `${t('Scheduler:')} ${text}`;
  for (const el of fields) {
    const v = s[el.dataset.k];
    if (el.type === 'checkbox') el.checked = !!v;
    else el.value = v ?? '';
  }
}

function read() {
  const out = { schedDays: dayBoxes.filter(b => b.checked).map(b => Number(b.value)) };
  for (const el of fields) {
    const k = el.dataset.k;
    if (el.type === 'checkbox') out[k] = el.checked;
    else if (el.type === 'number') {
      let n = Number(el.value);
      if (!isFinite(n)) n = DEFAULT_SETTINGS[k];
      if (el.min !== '') n = Math.max(Number(el.min), n);
      if (el.max !== '') n = Math.min(Number(el.max), n);
      out[k] = Math.round(n);
    } else if (el.type === 'time') out[k] = el.value || DEFAULT_SETTINGS[k];
    else out[k] = el.value;
  }
  return out;
}

async function save(s) {
  const res = await send({ cmd: 'setSettings', settings: s });
  if (res && res.settings) fill(res.settings);
  showSaved();
}

function showSaved() {
  const el = document.getElementById('saved');
  el.style.opacity = 1;
  setTimeout(() => { el.style.opacity = 0; }, 1500);
}

document.getElementById('save').addEventListener('click', () => save(read()));
document.getElementById('reset').addEventListener('click', () => {
  if (confirm(t('Restore all options to their defaults? Your website rules and logins are kept.'))) {
    const { siteRules, ...rest } = DEFAULT_SETTINGS;
    save(rest);
  }
});
// Toggles save immediately; text/number fields save with the button.
for (const el of fields) {
  if (el.type === 'checkbox' || el.tagName === 'SELECT') el.addEventListener('change', () => save(read()));
  // Not on every change: typing a time passes through values that are not meant yet.
  if (el.type === 'time') el.addEventListener('blur', () => save(read()));
}

send({ cmd: 'getSettings' }).then(res => fill((res && res.settings) || DEFAULT_SETTINGS));

// ---------------------------------------------------------------- direct-to-folder saving

const $ = id => document.getElementById(id);
let current = {};

async function refreshFolder(s) {
  current = s || current;
  const state = await folderPermission(false).catch(() => 'none');
  const root = await getHandle('root').catch(() => null);
  $('direct-toggle').checked = !!current.directSave && !!root;
  $('grant-folder').hidden = !(root && state !== 'granted');
  $('folder-state').textContent = !root ? t('No folder chosen yet.')
    : state === 'granted' ? t('Folder: {name}', { name: root.name })
    : t('Folder: {name} — access needs to be granted again.', { name: root.name });
}

async function pickFolder() {
  try {
    const h = await window.showDirectoryPicker({ id: 'swiftget-root', mode: 'readwrite', startIn: 'downloads' });
    await setHandle('root', h);
    const res = await send({ cmd: 'setSettings', settings: { directSave: true, directFolder: h.name } });
    refreshFolder(res && res.settings);
  } catch (e) {
    if (e.name !== 'AbortError') alert(t('Could not use that folder: {error}', { error: e.message }));
  }
}

$('pick-folder').addEventListener('click', pickFolder);
$('grant-folder').addEventListener('click', async () => {
  await folderPermission(true).catch(() => {});
  refreshFolder();
});
$('direct-toggle').addEventListener('change', async e => {
  if (e.target.checked && !(await getHandle('root'))) {
    e.target.checked = false;
    return pickFolder();
  }
  const res = await send({ cmd: 'setSettings', settings: { directSave: e.target.checked } });
  refreshFolder(res && res.settings);
});
send({ cmd: 'getSettings' }).then(res => refreshFolder((res && res.settings) || {}));

// ---------------------------------------------------------------- rules for websites

const RULE_FIELDS = [['site', 'example.com'], ['folder', 'Work/Reports'], ['connections', ''], ['speedKB', '']];

function addRule(rule = {}) {
  const row = document.createElement('tr');
  for (const [key, hint] of RULE_FIELDS) {
    const box = Object.assign(document.createElement('input'), { type: hint ? 'text' : 'number', placeholder: hint, value: rule[key] || '', spellcheck: false });
    box.dataset.field = key;
    if (!hint) box.min = 1;
    if (key === 'connections') box.max = 32;
    box.setAttribute('aria-label', t({ site: 'Website', folder: 'Folder', connections: 'Connections', speedKB: 'Speed limit (KB/s)' }[key]));
    row.insertCell().append(box);
  }
  const del = Object.assign(document.createElement('button'), { textContent: '✕', title: t('Remove') });
  del.addEventListener('click', () => { row.remove(); saveRules(); });
  row.insertCell().append(del);
  $('rules').append(row);
  return row;
}

async function saveRules() {
  const siteRules = [...$('rules').rows].map(row => Object.fromEntries([...row.querySelectorAll('[data-field]')].map(b => [b.dataset.field, b.value])));
  const res = await send({ cmd: 'setSettings', settings: { siteRules } });
  if (res && res.settings) showSaved();
}
$('rules').addEventListener('change', saveRules);
$('add-rule').addEventListener('click', () => addRule().querySelector('input').focus());
send({ cmd: 'getSettings' }).then(res => ((res && res.settings.siteRules) || []).forEach(addRule));

// ---------------------------------------------------------------- site logins

async function showLogins() {
  const res = await send({ cmd: 'listLogins' });
  $('logins').textContent = '';
  for (const l of (res && res.logins) || []) {
    const row = $('logins').insertRow();
    row.insertCell().textContent = l.host;
    row.insertCell().textContent = l.user;
    row.insertCell().textContent = l.saved ? t('Remembered') : t('Until Chrome closes');
    const del = Object.assign(document.createElement('button'), { textContent: '✕', title: t('Remove') });
    del.addEventListener('click', async () => { await send({ cmd: 'removeLogin', host: l.host }); showLogins(); });
    row.insertCell().append(del);
  }
}
$('login-form').addEventListener('submit', async e => {
  e.preventDefault();
  const res = await send({ cmd: 'setLogin', host: $('login-host').value, user: $('login-user').value.trim(), password: $('login-password').value, remember: $('login-remember').checked });
  $('login-note').textContent = res && res.error ? tx(res.error) : '';
  if (res && res.error) return;
  $('login-host').value = $('login-user').value = $('login-password').value = '';
  showLogins();
});
showLogins();

// ---------------------------------------------------------------- new version, sound

function showUpdate(u) {
  if (!u) return;
  $('update-state').textContent = u.error ? `${t('Could not check for a new version.')} ${tx(u.error)}`
    : u.available ? t('SwiftGet {version} is available. You have {current}.', { version: u.version, current: u.current })
    : u.checked ? t('You have the newest version ({current}).', { current: u.current }) : t('You have version {current}.', { current: u.current });
  if (u.available) $('update-state').append(' ', Object.assign(document.createElement('a'), { href: u.page, target: '_blank', textContent: t('Get it') }));
}
send({ cmd: 'getUpdate' }).then(showUpdate);
$('update-now').addEventListener('click', async () => {
  $('update-state').textContent = t('Checking…');
  showUpdate(await send({ cmd: 'checkUpdate' }));
});
$('play-sound').addEventListener('click', () => send({ cmd: 'chime' }));

// ---------------------------------------------------------------- backup

$('export').addEventListener('click', async () => {
  const res = await send({ cmd: 'export' });
  if (!res || !res.backup) return;
  const url = URL.createObjectURL(new Blob([JSON.stringify(res.backup, null, 1)], { type: 'application/json' }));
  Object.assign(document.createElement('a'), { href: url, download: `SwiftGet backup ${new Date().toLocaleDateString('sv')}.json` }).click();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
});
$('import').addEventListener('click', () => $('import-file').click());
$('import-file').addEventListener('change', async e => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  if (!confirm(t('Import "{name}"? Your options are replaced by the ones in the file. Its downloads are added to your list.', { name: file.name }))) return;
  const res = await send({ cmd: 'import', text: await file.text() });
  if (!res || res.error) return alert(tx((res && res.error) || 'Error'));
  alert(t('Import finished. Downloads added: {n}. Already in the list: {s}.', { n: res.added, s: res.skipped }));
  location.reload();
});
