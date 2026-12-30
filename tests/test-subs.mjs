import { pathToFileURL } from 'node:url';
const EXT = process.argv[2];
const { joinVtt, pickSubtitles, toSrt } = await import(pathToFileURL(EXT + '/lib/subs.js').href);
const { audioFrame } = await import(pathToFileURL(EXT + '/lib/ts.js').href);
let failures = 0;
const check = (n, ok, x = '') => { console.log(`${ok ? 'PASS' : 'FAIL'} ${n} ${x}`); if (!ok) failures++; };

// Segmented HLS WebVTT: each segment maps local 0 to a later MPEGTS; one cue repeats across the boundary.
const seg1 = 'WEBVTT\nX-TIMESTAMP-MAP=MPEGTS:900000,LOCAL:00:00:00.000\n\n1\n00:00:01.000 --> 00:00:03.500 line:90%\nHello <b>there</b>\n\n00:00:05.000 --> 00:00:06.500\nCrosses boundary';
const seg2 = '\uFEFFWEBVTT\r\nX-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:1440000\r\n\r\nNOTE skip me\r\n\r\n00:00:05.000 --> 00:00:06.500\r\nCrosses boundary\r\n\r\n00:00:06.000 --> 00:00:08.000\r\nSecond part';
// seg2 cue "Crosses boundary" with shift (1440000-900000)/90000 = 6s would be 11s: different time, so not a duplicate.
const r = joinVtt([seg1, seg2, 'garbage']);
const lines = r.text.split('\n');
check('header + cue count', lines[0] === 'WEBVTT' && r.cues === 4, String(r.cues));
check('timestamp map shifts later segments', r.text.includes('00:00:12.000 --> 00:00:14.000\nSecond part'));
check('first segment times kept, cue settings + id kept', r.text.includes('1\n00:00:01.000 --> 00:00:03.500 line:90%\nHello <b>there</b>'));
check('NOTE blocks dropped, no CR left', !r.text.includes('NOTE') && !r.text.includes('\r'));
const dup = joinVtt([seg1, seg1]);
check('identical cues from repeated segments kept once', dup.cues === 2);
const longH = joinVtt(['WEBVTT\n\n01:02:03.456 --> 01:02:05.000\nx']);
check('hour timestamps', longH.text.includes('01:02:03.456 --> 01:02:05.000'));

const srt = toSrt(joinVtt(['WEBVTT\n\n00:01.000 --> 00:03.500 line:90%\n<v Anna>Hello <b>there</b> &amp; <c.yellow>you</c>\n\n00:04.000 --> 00:05.000\n<c></c>\n\n01:00:06.000 --> 01:00:07.250\nLine 1\nLine 2 &lt;3']).list);
check('SRT', srt === '1\n00:00:01,000 --> 00:00:03,500\nHello <b>there</b> & you\n\n2\n01:00:06,000 --> 01:00:07,250\nLine 1\nLine 2 <3\n', JSON.stringify(srt));

const tracks = [{ id: 'a', lang: 'fr', isDefault: true }, { id: 'b', lang: 'en-US' }, { id: 'c', lang: 'en', forced: true }];
check('auto: browser language wins (not forced)', pickSubtitles(tracks, undefined, true, 'en-GB')[0].id === 'b');
check('auto: else stream default', pickSubtitles(tracks, undefined, true, 'de')[0].id === 'a');
check('auto off -> none', pickSubtitles(tracks, undefined, false, 'en').length === 0);
check('explicit choice / all / none', pickSubtitles(tracks, 'c')[0].id === 'c' && pickSubtitles(tracks, 'all').length === 3 && pickSubtitles(tracks, 'none').length === 0);

// Audio frame headers with known frame sizes.
const hdr = bytes => { const u = new Uint8Array(16); u.set(bytes); return u; };
const mp3 = audioFrame(hdr([0xff, 0xfb, 0x90, 0x00]), 0); // MPEG1 L3 128k 44.1k no pad
check('MP3 128k/44.1k = 417 bytes, 1152 samples', mp3 && mp3.len === 417 && mp3.samples === 1152 && mp3.rate === 44100 && mp3.streamId === 0xc0, JSON.stringify(mp3));
const mp3p = audioFrame(hdr([0xff, 0xfb, 0x92, 0x00]), 0);
check('MP3 padding bit -> 418', mp3p && mp3p.len === 418);
const mp3v2 = audioFrame(hdr([0xff, 0xf3, 0x80, 0x00]), 0); // MPEG2 L3 64k 22.05k
check('MPEG-2 L3 64k/22.05k = 208 bytes, 576 samples', mp3v2 && mp3v2.len === 208 && mp3v2.samples === 576, JSON.stringify(mp3v2));
const ac3 = audioFrame(hdr([0x0b, 0x77, 0, 0, 0x1e, 0x40]), 0); // fscod 0 (48k), code 30 -> 448k, bsid 8
check('AC-3 448k/48k = 1792 bytes', ac3 && ac3.len === 1792 && ac3.samples === 1536 && ac3.streamId === 0xbd, JSON.stringify(ac3));
const ac3b = audioFrame(hdr([0x0b, 0x77, 0, 0, 0x55, 0x40]), 0); // fscod 1 (44.1k), code 21 -> 192k odd
check('AC-3 192k/44.1k odd = 836 bytes', ac3b && ac3b.len === 836 && ac3b.rate === 44100, JSON.stringify(ac3b));
const eac3 = audioFrame(hdr([0x0b, 0x77, 0x02, 0xff, 0x3f, 0x80]), 0); // frmsiz 767 -> 1536 bytes, 48k, 6 blocks, bsid 16
check('E-AC-3 frame size + 1536 samples', eac3 && eac3.len === 1536 && eac3.samples === 1536 && eac3.rate === 48000, JSON.stringify(eac3));
const adts = audioFrame(hdr([0xff, 0xf1, 0x50, 0x80, 0x2e, 0x7f, 0xfc]), 0);
check('ADTS still recognised, not as MP3', adts && adts.samples === 1024 && adts.rate === 44100, JSON.stringify(adts));
check('junk rejected', audioFrame(hdr([0xff, 0xfb, 0xf0, 0]), 0) === null && audioFrame(hdr([1, 2, 3]), 0) === null);
console.log(failures ? `${failures} FAILED` : 'ALL PASSED');
process.exit(failures ? 1 : 0);
