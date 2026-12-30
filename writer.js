// Writer worker. Two modes per download:
//  - temp:   an OPFS file with a sync access handle (fast positional writes),
//            later handed to chrome.downloads (needs ~2x disk space at the end)
//  - direct: the final file inside the folder the user picked, written in
//            place through a FileSystemWritableFileStream (no second copy)
import { getHandle } from './lib/idb.js';

const handles = new Map(); // id -> { kind, ... }
let rootPromise = null;

function opfs() {
  if (!rootPromise) rootPromise = navigator.storage.getDirectory();
  return rootPromise;
}

const tempName = id => `${id}.part`;

async function folderRoot() {
  const root = await getHandle('root');
  if (!root) throw new Error('No download folder is set. Choose one in SwiftGet Options.');
  if (root.queryPermission) {
    const state = await root.queryPermission({ mode: 'readwrite' });
    if (state !== 'granted') {
      throw new Error('PERMISSION: SwiftGet needs permission to write to your download folder again. Open the manager and click "Grant access".');
    }
  }
  return root;
}

async function walk(root, dirs, create) {
  let dir = root;
  for (const d of dirs) dir = await dir.getDirectoryHandle(d, { create });
  return dir;
}

async function exists(dir, name) {
  try { await dir.getFileHandle(name); return true; } catch { return false; }
}

async function uniqueName(dir, name) {
  if (!(await exists(dir, name))) return name;
  const dot = name.lastIndexOf('.');
  const base = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  for (let i = 1; i < 10000; i++) {
    const n = `${base} (${i})${ext}`;
    if (!(await exists(dir, n))) return n;
  }
  throw new Error('Could not find a free file name');
}

function splitPath(direct) {
  const parts = direct.path.split('/').filter(Boolean);
  const name = parts.pop();
  return { dirs: parts, name: direct.diskName || name };
}

async function open(id, direct) {
  if (handles.has(id)) return { size: await sizeOf(handles.get(id)) };
  if (!direct) {
    const dir = await opfs();
    const fh = await dir.getFileHandle(tempName(id), { create: true });
    const handle = await fh.createSyncAccessHandle();
    handles.set(id, { kind: 'temp', handle });
    return { size: handle.getSize() };
  }
  const root = await folderRoot();
  const { dirs, name: wanted } = splitPath(direct);
  const dir = await walk(root, dirs, true);
  const name = direct.diskName ? wanted : await uniqueName(dir, wanted);
  const fh = await dir.getFileHandle(name, { create: true });
  const w = await fh.createWritable({ keepExistingData: true });
  const h = { kind: 'direct', fh, w, chain: Promise.resolve(), error: null };
  handles.set(id, h);
  return { size: (await fh.getFile()).size, diskName: name, diskPath: [root.name, ...dirs, name].join('/') };
}

async function sizeOf(h) {
  return h.kind === 'temp' ? h.handle.getSize() : (await h.fh.getFile()).size;
}

function queue(id, h, fn) {
  h.chain = h.chain.then(fn).catch(err => {
    if (!h.error) {
      h.error = err;
      self.postMessage({ op: 'writeError', id, error: err.message });
    }
  });
  return h.chain;
}

async function close(id) {
  const h = handles.get(id);
  if (!h) return null;
  handles.delete(id);
  if (h.kind === 'temp') {
    try { h.handle.flush(); } catch { /* ignore */ }
    const size = h.handle.getSize();
    h.handle.close();
    return size;
  }
  await h.chain;
  if (h.error) {
    await h.w.abort().catch(() => {});
    throw h.error;
  }
  await h.w.close(); // commits the data into the real file
  return (await h.fh.getFile()).size;
}

async function remove(id, direct) {
  const h = handles.get(id);
  if (h) {
    handles.delete(id);
    if (h.kind === 'temp') h.handle.close();
    else { await h.chain; await h.w.abort().catch(() => {}); }
  }
  if (direct && direct.diskName) {
    try {
      const root = await folderRoot();
      const { dirs, name } = splitPath(direct);
      const dir = await walk(root, dirs, false);
      await dir.removeEntry(name);
    } catch { /* already gone */ }
    return;
  }
  const dir = await opfs();
  try { await dir.removeEntry(tempName(id)); } catch { /* not found */ }
}

// One operation at a time per download: a pause can arrive while the file is still being
// opened, and a second open must not overlap the first.
const busy = new Map(); // id -> the last operation still running
self.onmessage = e => {
  const { id } = e.data;
  const before = busy.get(id);
  const p = before ? before.then(() => handle(e)) : handle(e);
  busy.set(id, p);
  p.then(() => { if (busy.get(id) === p) busy.delete(id); });
};

async function handle(e) {
  const { op, id, reqId } = e.data;
  try {
    let result;
    switch (op) {
      case 'open':
        result = await open(id, e.data.direct);
        break;
      case 'write': {
        const h = handles.get(id);
        if (!h) throw new Error('File not open');
        const data = new Uint8Array(e.data.buf);
        const at = e.data.at;
        if (h.kind === 'temp') {
          let written = 0;
          while (written < data.length) {
            const n = h.handle.write(data.subarray(written), { at: at + written });
            if (n <= 0) throw new Error('Disk write failed (storage full?)');
            written += n;
          }
        } else {
          queue(id, h, () => h.w.write({ type: 'write', position: at, data }));
        }
        return; // fire and forget
      }
      case 'truncate': {
        const h = handles.get(id);
        if (h && h.kind === 'temp') h.handle.truncate(e.data.size);
        else if (h) await queue(id, h, () => h.w.truncate(e.data.size));
        break;
      }
      case 'close':
        result = await close(id);
        break;
      case 'saveText': {
        // Small side file (subtitles) next to a direct-mode download.
        const root = await folderRoot();
        const { dirs, name: wanted } = splitPath(e.data.direct);
        const dir = await walk(root, dirs, true);
        const name = await uniqueName(dir, wanted);
        const w = await (await dir.getFileHandle(name, { create: true })).createWritable();
        await w.write(e.data.text);
        await w.close();
        result = { diskPath: [root.name, ...dirs, name].join('/') };
        break;
      }
      case 'commit': {
        // Direct mode: make everything written so far permanent, then keep going.
        const h = handles.get(id);
        if (!h || h.kind !== 'direct') { result = null; break; }
        await queue(id, h, async () => {
          await h.w.close();
          h.w = await h.fh.createWritable({ keepExistingData: true });
        });
        if (h.error) throw h.error;
        result = (await h.fh.getFile()).size;
        break;
      }
      case 'read': {
        // Bytes that are already there, while the download goes on.
        const h = handles.get(id);
        if (!h) throw new Error('File not open');
        const { at, length } = e.data;
        if (h.kind === 'temp') {
          result = new Uint8Array(length);
          result = result.subarray(0, h.handle.read(result, { at }));
        } else {
          await queue(id, h, async () => {
            await h.w.close();
            h.w = await h.fh.createWritable({ keepExistingData: true });
          });
          if (h.error) throw h.error;
          result = new Uint8Array(await (await h.fh.getFile()).slice(at, at + length).arrayBuffer());
        }
        break;
      }
      case 'file': {
        // The finished or paused file itself, for checking it.
        const direct = e.data.direct;
        if (direct) {
          const { dirs, name } = splitPath(direct);
          result = await (await (await walk(await folderRoot(), dirs, false)).getFileHandle(name)).getFile();
        } else result = await (await (await opfs()).getFileHandle(tempName(id))).getFile();
        break;
      }
      case 'delete':
        await remove(id, e.data.direct);
        break;
      default:
        throw new Error('Unknown op ' + op);
    }
    if (reqId !== undefined) self.postMessage({ reqId, ok: true, result });
  } catch (err) {
    if (reqId !== undefined) self.postMessage({ reqId, ok: false, error: err.message });
    else self.postMessage({ op: 'writeError', id, error: err.message });
  }
}
