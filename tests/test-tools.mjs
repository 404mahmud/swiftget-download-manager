// Checksums, link patterns, website rules and backup files.
import crypto from 'node:crypto';
import { hashBlob, parseChecksum } from '../lib/hash.js';
import { expandPattern, linksFromText } from '../lib/batch.js';
import { cleanFolder, cleanRules, ruleFor } from '../lib/rules.js';
import { makeBackup, readBackup } from '../lib/backup.js';
import { DEFAULT_SETTINGS } from '../lib/util.js';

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
console.log(failures ? `${failures} FAILED` : 'ALL PASSED');
process.exit(failures ? 1 : 0);
