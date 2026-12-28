// Minimal HLS (m3u8) playlist parser: master playlists, media playlists,
// AES-128 keys, EXT-X-MAP init segments and EXT-X-BYTERANGE.

function parseAttrs(str) {
  const out = {};
  const re = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/g;
  let m;
  while ((m = re.exec(str))) {
    let v = m[2];
    if (v.startsWith('"')) v = v.slice(1, -1);
    out[m[1]] = v;
  }
  return out;
}

function resolve(uri, base) {
  try { return new URL(uri, base).href; } catch { return uri; }
}

function parseByteRange(value, prevEnd) {
  const [len, off] = value.split('@');
  const length = parseInt(len, 10);
  const offset = off !== undefined ? parseInt(off, 10) : prevEnd;
  return { offset, length };
}

export function parsePlaylist(text, baseUrl) {
  const lines = String(text).split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  if (!lines.length || !lines[0].startsWith('#EXTM3U')) {
    throw new Error('Not an HLS playlist');
  }

  if (lines.some(l => l.startsWith('#EXT-X-STREAM-INF'))) {
    const variants = [];
    const audio = [];
    const subtitles = [];
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      if (l.startsWith('#EXT-X-STREAM-INF:')) {
        const a = parseAttrs(l.substring(18));
        let j = i + 1;
        while (j < lines.length && lines[j].startsWith('#')) j++;
        if (j < lines.length) {
          variants.push({
            url: resolve(lines[j], baseUrl),
            bandwidth: parseInt(a.BANDWIDTH || a['AVERAGE-BANDWIDTH'] || '0', 10),
            resolution: a.RESOLUTION || '',
            codecs: a.CODECS || '',
            audioGroup: a.AUDIO || '',
            subGroup: a.SUBTITLES || ''
          });
          i = j;
        }
      } else if (l.startsWith('#EXT-X-MEDIA:')) {
        const a = parseAttrs(l.substring(13));
        if (a.TYPE === 'AUDIO' && a.URI) {
          audio.push({ url: resolve(a.URI, baseUrl), group: a['GROUP-ID'], name: a.NAME || a.LANGUAGE || 'Audio', lang: a.LANGUAGE || '', isDefault: a.DEFAULT === 'YES' });
        } else if (a.TYPE === 'SUBTITLES' && a.URI) {
          const url = resolve(a.URI, baseUrl);
          subtitles.push({ id: url, url, group: a['GROUP-ID'], name: a.NAME || a.LANGUAGE || 'Subtitles', lang: a.LANGUAGE || '', isDefault: a.DEFAULT === 'YES', forced: a.FORCED === 'YES' });
        }
      }
    }
    variants.sort((a, b) => b.bandwidth - a.bandwidth);
    // The first entry is the default. When its sound is Dolby (which many players
    // cannot decode), prefer the same picture with AAC if the stream offers it.
    const top = variants[0];
    if (top && /[ae]c-3/i.test(top.codecs)) {
      const video = c => (c.split(',').find(x => /^\s*(avc|hvc|hev|dvh|vp|av01)/i.test(x)) || '').trim().slice(0, 4);
      const i = variants.findIndex(v => v.resolution === top.resolution && /mp4a/i.test(v.codecs) && video(v.codecs) === video(top.codecs));
      if (i > 0) variants.unshift(...variants.splice(i, 1));
    }
    return { type: 'master', variants, audio, subtitles };
  }

  const segments = [];
  let mediaSequence = 0;
  let key = null;
  let map = null;
  let duration = 0;
  let pendingDuration = 0;
  let pendingRange = null;
  let prevRangeEnd = 0;
  let ended = false;
  let target = 0;
  let event = false;
  let disc = 0;   // discontinuity number: timestamps restart when it changes
  let gap = false;

  for (const l of lines) {
    if (l.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      mediaSequence = parseInt(l.substring(22), 10) || 0;
    } else if (l.startsWith('#EXT-X-TARGETDURATION:')) {
      target = parseFloat(l.substring(22)) || 0;
    } else if (l.startsWith('#EXT-X-PLAYLIST-TYPE:')) {
      if (/VOD/i.test(l)) ended = true;
      else event = true;
    } else if (l.startsWith('#EXT-X-DISCONTINUITY-SEQUENCE:')) {
      disc = parseInt(l.substring(30), 10) || 0;
    } else if (l === '#EXT-X-DISCONTINUITY') {
      disc++;
    } else if (l === '#EXT-X-GAP') {
      gap = true;
    } else if (l.startsWith('#EXT-X-KEY:')) {
      const a = parseAttrs(l.substring(11));
      if (!a.METHOD || a.METHOD === 'NONE') key = null;
      else key = { method: a.METHOD, uri: a.URI ? resolve(a.URI, baseUrl) : null, iv: a.IV || null, format: a.KEYFORMAT || 'identity' };
    } else if (l.startsWith('#EXT-X-MAP:')) {
      const a = parseAttrs(l.substring(11));
      map = { url: resolve(a.URI, baseUrl), range: a.BYTERANGE ? parseByteRange(a.BYTERANGE, 0) : null };
    } else if (l.startsWith('#EXTINF:')) {
      pendingDuration = parseFloat(l.substring(8)) || 0;
    } else if (l.startsWith('#EXT-X-BYTERANGE:')) {
      pendingRange = parseByteRange(l.substring(17), prevRangeEnd);
    } else if (l.startsWith('#EXT-X-ENDLIST')) {
      ended = true;
    } else if (!l.startsWith('#')) {
      const seg = {
        url: resolve(l, baseUrl),
        duration: pendingDuration,
        seq: mediaSequence + segments.length,
        key,
        map,
        range: pendingRange,
        disc,
        gap
      };
      gap = false;
      if (pendingRange) prevRangeEnd = pendingRange.offset + pendingRange.length;
      segments.push(seg);
      duration += pendingDuration;
      pendingDuration = 0;
      pendingRange = null;
    }
  }

  return {
    type: 'media', segments, duration, live: !ended, hasMap: !!map,
    target: target || Math.max(0, ...segments.map(s => s.duration)),
    fromStart: event || mediaSequence === 0 // nothing has dropped off the front yet
  };
}

export function ivForSegment(seg) {
  const iv = new Uint8Array(16);
  if (seg.key && seg.key.iv) {
    const hex = seg.key.iv.replace(/^0x/i, '').padStart(32, '0');
    for (let i = 0; i < 16; i++) iv[i] = parseInt(hex.substr(i * 2, 2), 16);
  } else {
    let n = seg.seq;
    for (let i = 15; i >= 12 && n > 0; i--) { iv[i] = n & 0xff; n = Math.floor(n / 256); }
  }
  return iv;
}

export function describeVariant(v) {
  const parts = [];
  if (v.resolution) parts.push(v.resolution.split('x')[1] + 'p');
  if (v.bandwidth) parts.push(`${(v.bandwidth / 1e6).toFixed(2)} Mbps`);
  if (/ec-3/i.test(v.codecs)) parts.push('Dolby E-AC-3 sound');
  else if (/ac-3/i.test(v.codecs)) parts.push('Dolby AC-3 sound');
  return parts.join(' · ') || 'Stream';
}
