// Checksums, link patterns, website rules and backup files.
import crypto from 'node:crypto';
import { hashBlob, parseChecksum } from '../lib/hash.js';
import { expandPattern, linksFromText } from '../lib/batch.js';
import { cleanFolder, cleanRules, ruleFor } from '../lib/rules.js';
import { makeBackup, readBackup } from '../lib/backup.js';
import { DEFAULT_SETTINGS } from '../lib/util.js';
import { moveInLine, lineUp, findDuplicate, retryWait, MAX_RETRIES } from '../lib/queue.js';
import { isNewer } from '../lib/update.js';

let failures = 0;
const check = (n, ok, x = '') => { console.log(`${ok ? 'PASS' : 'FAIL'} ${n} ${x}`); if (!ok) failures++; };
for (const algo of ['SHA-256', 'SHA-1', 'MD5']) {
  let ok = true;
  for (const n of [0, 1, 55, 56, 63, 64, 65, 119, 128, 1000, 300001]) {
    const b = crypto.randomBytes(n);
    ok &&= (await hashBlob(new Blob([b]), algo, () => {})) === crypto.createHash(algo.replace('-', '').toLowerCase()).update(b).digest('hex');
  }
  check(`${algo} right for all sizes`, ok);
}
const hex = 'AB'.repeat(32);
check('checksum with file name and label', parseChecksum(`${hex}  file.zip`)?.hex === hex.toLowerCase() && parseChecksum(`sha256:${hex}`)?.algo === 'SHA-256' && parseChecksum('ab'.repeat(16)).algo === 'MD5' && parseChecksum('ab'.repeat(20)).algo === 'SHA-1');
check('no checksum', parseChecksum('') === null && parseChecksum('hello') === null && parseChecksum('ab'.repeat(18)) === null);
check('patterns', expandPattern('http://x/[08-11].jpg').join() === ['08', '09', 10, 11].map(n => `http://x/${n}.jpg`).join() && expandPattern('http://x/[0-10:5]').length === 3 && expandPattern('http://x/[a-c][1-2]').length === 6);
check('huge pattern limited', (() => { const r = linksFromText('http://x/[1-999999999].jpg', 1000); return r.urls.length === 1000 && r.full; })());
check('links in a text, no doubles', linksFromText('see http://a.b/1, (http://a.b/2) and http://a.b/1.').urls.join() === 'http://a.b/1,http://a.b/2');
check('folder stays inside the download folder', cleanFolder('../../x') === 'x' && cleanFolder('/a//b/') === 'a/b' && !/[:\\]/.test(cleanFolder('C:\\x')));
const rules = cleanRules([{ site: 'https://www.Example.com/abc', folder: 'A' }, { site: 'cdn.example.com', folder: 'B', connections: 99, speedKB: -1 }, { site: '' }]);
check('rules tidied', rules.length === 2 && (rules[1].connections || 0) <= 32 && !(rules[1].speedKB < 0), JSON.stringify(rules));
check('rule: by address, by page, most exact first', ruleFor(rules, 'http://cdn.example.com/f').folder === 'B' && ruleFor(rules, 'http://other.net/f', 'https://www.example.com/p')?.folder === 'A' && !ruleFor(rules, 'http://notexample.com/f'));
const made = makeBackup({ ...DEFAULT_SETTINGS, connections: 9, directSave: true, directFolder: 'x' }, [{ id: 'abcdef12', url: 'https://a.b/c', type: 'hls', filename: 'c.ts', status: 'downloading', hls: { variantUrl: 'https://a.b/v', done: 5 } }]);
const back = readBackup(JSON.stringify(made));
check('backup and back', back.settings.connections === 9 && !('directSave' in back.settings) && back.downloads[0].stream.variantUrl === 'https://a.b/v' && !('done' in back.downloads[0].stream));
check('wrong types ignored', !('connections' in readBackup(JSON.stringify({ app: 'SwiftGet', format: 1, settings: { connections: '9' } })).settings));
const line = () => 'abcde'.split('').map((id, i) => ({ id, createdAt: i < 2 ? 5 : 5 + i, status: id === 'c' ? 'completed' : 'queued' })); // a and b came at the same moment
const moved = (ids, to, times = 1) => { const l = line(); for (let i = 0; i < times; i++) moveInLine(l, ids, to); return lineUp(l).map(r => r.id).join(''); };
check('queue order', moved(['d'], 'up') === 'adbe' && moved(['a'], 'down') === 'bade' && moved(['e'], 'top') === 'eabd' && moved(['a', 'b'], 'bottom') === 'deab', [moved(['d'], 'up'), moved(['a'], 'down'), moved(['e'], 'top'), moved(['a', 'b'], 'bottom')].join());
check('queue order: several together, stops at the end', moved(['d', 'e'], 'up') === 'adeb' && moved(['d', 'e'], 'up', 9) === 'deab' && moved(['a', 'b'], 'down', 9) === 'deab' && moved(['c'], 'top') === 'abde');
const list = [{ id: 1, url: 'http://a/f.zip', type: 'http', size: 2e6, filename: 'f.zip', status: 'completed', createdAt: 1 }, { id: 2, url: 'http://a/s', type: 'hls', hls: { live: true }, createdAt: 2 }];
check('duplicates', findDuplicate(list, { url: 'http://a/f.zip#x' })?.id === 1 && findDuplicate(list, { url: 'http://b/z', filename: 'f.zip', size: 2e6 })?.id === 1);
check('no duplicates: new contents, live, other file', !findDuplicate(list, { url: 'http://a/f.zip', size: 3e6 }) && !findDuplicate(list, { url: 'http://a/s' }) && !findDuplicate(list, { url: 'http://b/z', filename: 'f.zip', size: 1e6 }));
check('waiting times', retryWait(0) === 1 && retryWait(5) === 30 && retryWait(11) === 30 && retryWait(MAX_RETRIES) === null);
check('newer versions', isNewer('1.10.0', '1.9.9') && isNewer('2.0', '1.9.9') && !isNewer('1.2.0', '1.2.0') && !isNewer('1.2', '1.2.0') && !isNewer('1.1.9', '1.2.0'));
console.log(failures ? `${failures} FAILED` : 'ALL PASSED');
process.exit(failures ? 1 : 0);
