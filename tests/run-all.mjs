// node tests/run-all.mjs : runs every offline suite against this checkout.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const EXT = path.dirname(here);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'swiftget-'));
const media = path.join(tmp, 'media');
fs.mkdirSync(media);
let bad = 0;
const run = (name, args, label = name) => new Promise(done => {
  const p = spawn(process.execPath, [path.join(here, name), ...args], { timeout: 300000 });
  let out = '';
  p.stdout.on('data', d => { out += d; });
  p.stderr.on('data', d => { out += d; });
  p.on('close', code => {
    const passed = (out.match(/^PASS/gm) || []).length;
    console.log(`${code === 0 ? 'ok  ' : 'FAIL'} ${label} (${passed} checks)`);
    if (code !== 0) { bad++; console.log(out.split('\n').filter(l => !l.startsWith('PASS')).slice(0, 25).join('\n')); }
    done();
  });
});
await run('gen-media.mjs', [media]);
// Every suite has its own Chrome profile and server. On a PC with many cores six at a time is still reliable.
const jobs = [
  ['e2e-schedule.mjs', 'alarm'], ['e2e-fixes.mjs'], ['e2e-quick.mjs'], ['e2e-streams.mjs'], ['e2e-more.mjs', 'sound'], ['e2e-more.mjs', 'rest'], ['e2e-schedule.mjs', 'rest'], ['e2e.mjs'], ['e2e-detect.mjs'],
  ['e2e-live.mjs', 'hls'], ['e2e-live.mjs', 'trouble'], ['e2e-live.mjs', 'dash'], ['test-live.mjs'],
  ['e2e-manage.mjs'], ['e2e-convert.mjs'], ['e2e-rapid.mjs'], ['test-remux.mjs'], ['test-sound.mjs'], ['test-i18n.mjs'], ['test-tools.mjs'],
  ['test-engine.mjs'], ['test-ts.mjs'], ['test-subs.mjs'], ['test-schedule.mjs']
];
await Promise.all(Array.from({ length: os.availableParallelism() >= 16 ? 6 : 3 }).map(async () => {
  for (let job; (job = jobs.shift());) {
    const [name, part] = job;
    const label = part ? `${name} ${part}` : name;
    await run(name, [EXT, path.join(tmp, label.replace(/\W/g, '-')), media, ...(part ? [part] : [])], label);
  }
}));
try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }); } catch { console.log('left behind:', tmp); }
console.log(bad ? `${bad} suite(s) failed` : 'ALL SUITES PASSED');
process.exit(bad ? 1 : 0);
