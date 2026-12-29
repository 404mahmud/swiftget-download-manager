// Worker: hashes a file without holding up the page or the download engine.
import { hashBlob } from './lib/hash.js';

self.onmessage = async e => {
  const { id, file, algo } = e.data;
  try {
    let last = 0;
    const hex = await hashBlob(file, algo, p => {
      if (Date.now() - last < 200) return;
      last = Date.now();
      self.postMessage({ id, progress: p });
    });
    self.postMessage({ id, hex });
  } catch (err) {
    self.postMessage({ id, error: err.message });
  }
};
