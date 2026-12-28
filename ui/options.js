import { DEFAULT_SETTINGS, send } from '../lib/util.js';
import { DAY_NAMES, describeSchedule } from '../lib/schedule.js';
import { getHandle, setHandle, folderPermission } from '../lib/idb.js';

const fields = [...document.querySelectorAll('[data-k]')];

const dayBoxes = [1, 2, 3, 4, 5, 6, 0].map(d => {
  const label = document.createElement('label');
  const box = Object.assign(document.createElement('input'), { type: 'checkbox', value: d });
  box.addEventListener('change', () => save(read()));
  label.append(box, DAY_NAMES[d]);
  document.getElementById('sched-days').append(label);
  return box;
});

function fill(s) {
  for (const b of dayBoxes) b.checked = (s.schedDays || []).includes(Number(b.value));
  const text = describeSchedule(s);
  document.getElementById('sched-state').textContent = text && `Scheduler ${text}.`;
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
  const el = document.getElementById('saved');
  el.style.opacity = 1;
  setTimeout(() => { el.style.opacity = 0; }, 1500);
}

document.getElementById('save').addEventListener('click', () => save(read()));
document.getElementById('reset').addEventListener('click', () => {
  if (confirm('Restore all options to their defaults?')) save({ ...DEFAULT_SETTINGS });
});
// Toggles save immediately; text/number fields save with the button.
for (const el of fields) {
  if (el.type === 'checkbox') el.addEventListener('change', () => save(read()));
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
  $('folder-state').textContent = !root ? 'No folder chosen yet.'
    : state === 'granted' ? `Folder: ${root.name}`
    : `Folder: ${root.name} — access needs to be granted again.`;
}

async function pickFolder() {
  try {
    const h = await window.showDirectoryPicker({ id: 'swiftget-root', mode: 'readwrite', startIn: 'downloads' });
    await setHandle('root', h);
    const res = await send({ cmd: 'setSettings', settings: { directSave: true, directFolder: h.name } });
    refreshFolder(res && res.settings);
  } catch (e) {
    if (e.name !== 'AbortError') alert('Could not use that folder: ' + e.message);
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
