// Live recording logic: which segments are picked, and how timestamps are kept continuous.
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const at = f => pathToFileURL(path.join(process.argv[2], f)).href;
const { LiveCursor, LiveClock } = await import(at('lib/live.js'));
const { parsePlaylist } = await import(at('lib/hls.js'));
const { liveSegments } = await import(at('lib/dash.js'));
let failures = 0;
const check = (n, ok, x = '') => { console.log(`${ok ? 'PASS' : 'FAIL'} ${n} ${x}`); if (!ok) failures++; };
const segs = (from, to, gen = 0, d = 2) => Array.from({ length: to - from + 1 }, (_, i) => ({ pos: from + i, next: from + i + 1, step: 1, gen, duration: d, url: `${from + i}` }));
const ids = (r, t) => r.jobs.filter(j => j.track === t).map(j => j.pos).join();

let c = new LiveCursor();
let r = c.take({ v: segs(100, 110), a: segs(500, 521, 0, 1) });
check('from now: last three, sound a little longer', ids(r, 'v') === '108,109,110' && ids(r, 'a') === '514,515,516,517,518,519,520,521', `${ids(r, 'v')} | ${ids(r, 'a')}`);
r = c.take({ v: segs(100, 110), a: segs(500, 521, 0, 1) });
check('unchanged playlist gives nothing', !r.jobs.length && !r.missed);
r = c.take({ v: segs(103, 112), a: segs(506, 525, 0, 1) });
check('only new segments, no hole', ids(r, 'v') === '111,112' && r.missed === 0 && r.jobs[0].gen === '0/0');
r = c.take({ v: segs(120, 122), a: segs(540, 545, 0, 1) });
check('hole on both tracks: counted and closed', r.missed === 7 + 14 && r.jobs.every(j => j.gen === '1/0'), r.missed);
r = c.take({ v: segs(125, 126), a: segs(546, 549, 0, 1) });
check('hole on one track only: counted, not closed', r.missed === 2 && r.jobs.every(j => j.gen === '1/0'));
r = c.take({ v: segs(125, 126), a: segs(540, 549, 0, 1) });
check('slightly older copy from a cache is ignored', !r.jobs.length);
r = c.take({ v: segs(0, 2), a: segs(0, 5, 0, 1) });
check('broadcaster restarted the numbering', ids(r, 'v') === '0,1,2' && r.missed === 0 && r.jobs[0].gen === '2/0');
c = new LiveCursor();
check('from the start takes everything', c.take({ v: segs(0, 9) }, { fromStart: true }).jobs.length === 10);
c = new LiveCursor({ last: { v: { pos: 5, next: 6 } }, epoch: 0 });
check('resume soon enough: no hole', ids(c.take({ v: segs(3, 8) }), 'v') === '6,7,8' && c.epoch === 0);
c = new LiveCursor();
c.take({ v: [{ pos: 0, next: 4, step: 4, at: 0, gen: 0, duration: 4 }] }, { fromStart: true });
check('uneven segment lengths are not a hole', c.take({ v: [{ pos: 4, next: 12, step: 8, at: 4, gen: 0, duration: 8 }, { pos: 12, next: 14, step: 2, at: 12, gen: 0, duration: 2 }] }).missed === 0 && c.epoch === 0);
c = new LiveCursor();
check('pieces without a length keep their order', ids(c.take({ v: segs(0, 30, 0, 0) }, { fromStart: true }), 'v') === segs(0, 30).map(s => s.pos).join());

const k = new LiveClock();
k.begin('0/0', 1000); k.wrote('0/0', 'v', 1010); k.wrote('0/0', 'a', 1010.1);
k.begin('0/1', 50);
check('clock restart continues after what was written', Math.abs(50 - k.offset('0/1') - 10.1) < 1e-6 && 1012 - k.offset('0/0') === 12);
const k2 = new LiveClock(JSON.parse(JSON.stringify(k.state())));
check('clock survives pause', k2.offset('0/1') === k.offset('0/1') && !k2.empty && Math.abs(k2.end - 10.1) < 1e-6);

const pl = parsePlaylist(['#EXTM3U', '#EXT-X-TARGETDURATION:6', '#EXT-X-MEDIA-SEQUENCE:7', '#EXT-X-DISCONTINUITY-SEQUENCE:3', '#EXTINF:6,', 'a', '#EXT-X-DISCONTINUITY', '#EXT-X-GAP', '#EXTINF:6,', 'b', '#EXTINF:6,', 'c'].join('\n'), 'http://x/p.m3u8');
check('playlist: live tags', pl.live && !pl.fromStart && pl.target === 6 && pl.segments.map(s => s.disc).join() === '3,4,4' && pl.segments.map(s => s.gap).join() === 'false,true,false');
check('playlist: VOD type without an end tag is not live', !parsePlaylist('#EXTM3U\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXTINF:6,\na', 'http://x/').live);

const rep = { id: 'v', base: 'http://x/', tmpl: { media: '$Number$.m4s', initialization: 'i', duration: '2000', timescale: '1000', startNumber: '1' } };
let s = liveSegments(rep, { start: 100 }, { availableFrom: 1000, window: 10 }, 1121).segments;
check('DASH numbers follow the clock', s[0].url === 'http://x/6.m4s' && s.at(-1).url === 'http://x/10.m4s', s.map(x => x.url).join());
rep.tmpl = { media: '$Time$', timescale: '1', timeline: [{ t: 0, d: 2, r: -1 }] };
s = liveSegments(rep, { start: 0 }, { availableFrom: 0, window: 10 }, 9).segments;
check('DASH open-ended list stops at finished segments', s.length === 4, s.length);
// A header announcing a false length (version 0 and 1 boxes), as some live encoders send.
const { reserveDuration, readBoxes } = await import(at('lib/mp4.js'));
const box = (type, ...p) => { const b = Buffer.concat(p.map(x => Buffer.from(x))); const h = Buffer.alloc(8); h.writeUInt32BE(b.length + 8); h.write(type, 4); return Buffer.concat([h, b]); };
const head = (v, words) => { const b = Buffer.alloc(words * 4, 0x11); b.fill(0, 0, 4); b[0] = v; return b; };
const fake = new Uint8Array(box('moov', box('mvhd', head(0, 25)), box('trak', box('tkhd', head(1, 23)), box('mdia', box('mdhd', head(1, 9)))), box('mvex', box('trex', head(0, 6)))));
const fixed = Buffer.from(reserveDuration(fake).init), slot = reserveDuration(fake).slots[0];
const f = t => fixed.indexOf(t) - 4;
check('false length removed, only the length', fixed.readUInt32BE(f('mvhd') + 24) === 0 && fixed.readUInt32BE(f('mvhd') + 20) === 0x11111111 && fixed.readUInt32BE(f('mvhd') + 28) === 0x11111111 &&
  fixed.readBigUInt64BE(f('tkhd') + 36) === 0n && fixed.readUInt32BE(f('tkhd') + 32) === 0x11111111 && fixed.readUInt32BE(f('tkhd') + 44) === 0x11111111 &&
  fixed.readBigUInt64BE(f('mdhd') + 32) === 0n && fixed.readUInt32BE(f('mdhd') + 28) === 0x11111111 && fixed.readUInt32BE(f('mdhd') + 40) === 0x11111111 && slot.at === f('mehd') + 12 && readBoxes(fixed).length === 1);
console.log(failures ? `${failures} FAILED` : 'ALL PASSED');
process.exit(failures ? 1 : 0);
