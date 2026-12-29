// User names and passwords for servers that ask for them (HTTP sign-in).
// Kept only until Chrome closes, or on request encrypted in the extension's storage with
// a key that scripts cannot read out. That hides them from a look at the files, but not
// from someone who can use this Chrome profile, so nothing here ever returns a password
// to a page.
import { getHandle, setHandle } from './idb.js';

const b64 = u8 => btoa(String.fromCharCode(...u8));
const unb64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));

async function secretKey() {
  let key = await getHandle('loginKey');
  if (!key) {
    key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    await setHandle('loginKey', key);
  }
  return key;
}

/** Accepts an address or a bare host; keeps a port. */
export function loginHost(text) {
  const s = String(text || '').trim();
  try { return new URL(/^https?:\/\//i.test(s) ? s : 'http://' + s).host.toLowerCase(); } catch { return ''; }
}

const read = async area => (await chrome.storage[area].get('logins')).logins || {};

export async function listLogins() {
  const [local, session] = await Promise.all([read('local'), read('session')]);
  return Object.entries({ ...local, ...session }).map(([host, l]) => ({ host, user: l.user, saved: !session[host] }))
    .sort((a, b) => a.host.localeCompare(b.host));
}

export async function setLogin(address, user, password, remember) {
  const host = loginHost(address);
  if (!host) throw new Error('Enter the address of the website');
  if (!user) throw new Error('Enter the user name');
  await removeLogin(host);
  const area = remember ? 'local' : 'session';
  let entry = { user, password };
  if (remember) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await secretKey(), new TextEncoder().encode(password));
    entry = { user, iv: b64(iv), data: b64(new Uint8Array(data)) };
  }
  const all = await read(area);
  all[host] = entry;
  await chrome.storage[area].set({ logins: all });
  return host;
}

export async function removeLogin(host) {
  for (const area of ['local', 'session']) {
    const all = await read(area);
    if (!all[host]) continue;
    delete all[host];
    await chrome.storage[area].set({ logins: all });
  }
}

/** For the background only: { username, password } for exactly this host, or null. */
export async function credentialsFor(url) {
  const { host } = new URL(url);
  const session = (await read('session'))[host];
  if (session) return { username: session.user, password: session.password };
  const l = (await read('local'))[host];
  if (!l) return null;
  try {
    const data = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(l.iv) }, await secretKey(), unb64(l.data));
    return { username: l.user, password: new TextDecoder().decode(data) };
  } catch { return null; }
}
