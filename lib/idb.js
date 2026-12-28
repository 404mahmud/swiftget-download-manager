// Stores the user's chosen download folder handle (File System Access API).
const DB = 'swiftget';
const STORE = 'handles';

function open() {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(STORE);
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

async function tx(mode, fn) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const req = fn(db.transaction(STORE, mode).objectStore(STORE));
    req.onsuccess = () => resolve(req.result ?? null);
    req.onerror = () => reject(req.error);
  });
}

export const getHandle = key => tx('readonly', s => s.get(key));
export const setHandle = (key, value) => tx('readwrite', s => s.put(value, key));
export const deleteHandle = key => tx('readwrite', s => s.delete(key));

/** 'granted' | 'prompt' | 'denied' | 'none' (no folder chosen) */
export async function folderPermission(request = false) {
  const root = await getHandle('root');
  if (!root) return 'none';
  const o = { mode: 'readwrite' };
  let state = await root.queryPermission(o);
  if (state !== 'granted' && request) state = await root.requestPermission(o);
  return state;
}
