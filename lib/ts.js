// MPEG-TS joiner: adds a separate HLS audio rendition (TS, or packed AAC/MP3/
// AC-3/E-AC-3 with an ID3 timestamp) into the video transport stream as an extra PID.

const PKT = 188;
const AUDIO_PID = 0x1fe1;
const AUDIO_TYPES = new Set([0x03, 0x04, 0x0f, 0x11, 0x81, 0x87]);
const AAC_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i << 24;
    for (let k = 0; k < 8; k++) c = (c & 0x80000000) ? (c << 1) ^ 0x04c11db7 : c << 1;
    t[i] = c >>> 0;
  }
  return t;
})();

export function crc32mpeg(u8, start, end) {
  let crc = 0xffffffff;
  for (let i = start; i < end; i++) crc = ((crc << 8) ^ CRC_TABLE[((crc >>> 24) ^ u8[i]) & 0xff]) >>> 0;
  return crc >>> 0;
}

export function streamTypeForCodecs(codecs) {
  const c = String(codecs || '').toLowerCase();
  if (c.includes('ec-3')) return 0x87;
  if (c.includes('ac-3')) return 0x81;
  if (c.includes('mp4a.40.34') || c.includes('mp4a.6b')) return 0x03;
  return 0x0f; // AAC (ADTS)
}

export function looksLikeTs(u8) {
  return u8.length >= PKT * 2 && u8[0] === 0x47 && u8[PKT] === 0x47;
}

function pid(u8, p) { return ((u8[p + 1] & 0x1f) << 8) | u8[p + 2]; }
function pusi(u8, p) { return (u8[p + 1] & 0x40) !== 0; }
export function payloadStart(u8, p) {
  const afc = (u8[p + 3] >> 4) & 3;
  if (!(afc & 1)) return -1;
  return afc & 2 ? p + 5 + u8[p + 4] : p + 4;
}

export function syncOffset(u8) {
  for (let i = 0; i < Math.min(u8.length, PKT * 4); i++) {
    if (u8[i] === 0x47 && (i + PKT >= u8.length || u8[i + PKT] === 0x47)) return i;
  }
  return 0;
}

export function sectionStart(u8, p) {
  const ps = payloadStart(u8, p);
  if (ps < 0) return -1;
  return ps + 1 + u8[ps]; // skip pointer_field
}

export function parsePat(u8, p) {
  const s = sectionStart(u8, p);
  if (s < 0 || u8[s] !== 0x00) return null;
  const len = ((u8[s + 1] & 0x0f) << 8) | u8[s + 2];
  for (let i = s + 8; i + 4 <= s + 3 + len - 4; i += 4) {
    const prog = (u8[i] << 8) | u8[i + 1];
    if (prog !== 0) return ((u8[i + 2] & 0x1f) << 8) | u8[i + 3];
  }
  return null;
}

export function pmtStreams(u8, s) {
  const len = ((u8[s + 1] & 0x0f) << 8) | u8[s + 2];
  const pil = ((u8[s + 10] & 0x0f) << 8) | u8[s + 11];
  const out = [];
  let i = s + 12 + pil;
  const end = s + 3 + len - 4;
  while (i + 5 <= end) {
    const type = u8[i];
    const epid = ((u8[i + 1] & 0x1f) << 8) | u8[i + 2];
    const esil = ((u8[i + 3] & 0x0f) << 8) | u8[i + 4];
    // European broadcasts send Dolby as "private data" and name it in a descriptor.
    let kind = type;
    for (let d = i + 5; type === 0x06 && d + 2 <= i + 5 + esil; d += 2 + u8[d + 1]) {
      if (u8[d] === 0x6a) kind = 0x81;
      else if (u8[d] === 0x7a) kind = 0x87;
    }
    out.push({ type: kind, pid: epid });
    i += 5 + esil;
  }
  return out;
}

export class TsJoiner {
  constructor(audioStreamType = 0x0f, state = {}) {
    this.audioType = audioStreamType;
    this.cc = state.cc || 0;
    this.nextPts = state.nextPts ?? null;
    this.pmtPid = null;
    this.srcAudioPid = null;
  }

  state() {
    return { cc: this.cc, nextPts: this.nextPts };
  }

  /** Video segment: copies it and adds the audio stream to every PMT. */
  video(input) {
    const off = syncOffset(input);
    const u8 = input.slice(off, off + Math.floor((input.length - off) / PKT) * PKT);
    for (let p = 0; p + PKT <= u8.length; p += PKT) {
      if (u8[p] !== 0x47) continue;
      const id = pid(u8, p);
      if (id === 0 && pusi(u8, p)) {
        const pm = parsePat(u8, p);
        if (pm !== null) this.pmtPid = pm;
      } else if (id === this.pmtPid && pusi(u8, p)) {
        this.patchPmt(u8, p);
      }
    }
    return u8;
  }

  patchPmt(u8, p) {
    const s = sectionStart(u8, p);
    if (s < 0 || u8[s] !== 0x02) return;
    const len = ((u8[s + 1] & 0x0f) << 8) | u8[s + 2];
    if (pmtStreams(u8, s).some(e => e.pid === AUDIO_PID)) return;
    const bodyEnd = s + 3 + len - 4; // before CRC
    const newLen = len + 5;
    if (s + 3 + newLen > p + PKT) return; // would not fit in one packet; leave as is
    const entry = [this.audioType, 0xe0 | (AUDIO_PID >> 8), AUDIO_PID & 0xff, 0xf0, 0x00];
    u8.set(entry, bodyEnd); // overwrites the old CRC; a new one follows the entry

    u8[s + 1] = (u8[s + 1] & 0xf0) | ((newLen >> 8) & 0x0f);
    u8[s + 2] = newLen & 0xff;
    const crc = crc32mpeg(u8, s, bodyEnd + 5);
    u8[bodyEnd + 5] = crc >>> 24;
    u8[bodyEnd + 6] = (crc >>> 16) & 0xff;
    u8[bodyEnd + 7] = (crc >>> 8) & 0xff;
    u8[bodyEnd + 8] = crc & 0xff;
    u8.fill(0xff, bodyEnd + 9, p + PKT);
  }

  /** Audio rendition delivered as TS: keep only its audio PID, renumbered. */
  audioTs(input) {
    const off = syncOffset(input);
    const out = [];
    let pmt = null;
    for (let p = off; p + PKT <= input.length; p += PKT) {
      if (input[p] !== 0x47) continue;
      const id = pid(input, p);
      if (id === 0 && pusi(input, p)) { pmt = parsePat(input, p); continue; }
      if (id === pmt && pusi(input, p) && this.srcAudioPid === null) {
        const s = sectionStart(input, p);
        const a = s >= 0 ? pmtStreams(input, s).find(e => AUDIO_TYPES.has(e.type)) : null;
        if (a) this.srcAudioPid = a.pid;
        continue;
      }
      if (id !== this.srcAudioPid) continue;
      const pk = input.slice(p, p + PKT);
      pk[1] = (pk[1] & 0xe0) | (AUDIO_PID >> 8);
      pk[2] = AUDIO_PID & 0xff;
      if ((pk[3] >> 4) & 1) {
        pk[3] = (pk[3] & 0xf0) | (this.cc & 0x0f);
        this.cc = (this.cc + 1) & 0x0f;
      }
      out.push(pk);
    }
    return joinPackets(out);
  }

  /** Packed audio (ID3 timestamp + raw ADTS frames) -> PES -> TS packets. */
  packedAudio(u8) {
    let i = 0;
    let pts = null;
    while (i + 10 <= u8.length && u8[i] === 0x49 && u8[i + 1] === 0x44 && u8[i + 2] === 0x33) { // "ID3"
      const size = (u8[i + 6] << 21) | (u8[i + 7] << 14) | (u8[i + 8] << 7) | u8[i + 9];
      const t = id3Timestamp(u8, i, i + 10 + size);
      if (t !== null) pts = t;
      i += 10 + size;
    }
    if (pts === null) pts = this.nextPts ?? 0;
    const packets = [];
    let found = 0;
    while (i + 7 <= u8.length) {
      const f = audioFrame(u8, i);
      if (!f) { i++; continue; }
      if (i + f.len > u8.length) break;
      packets.push(...this.pes(u8.subarray(i, i + f.len), pts, f.streamId));
      pts = (pts + Math.round((f.samples * 90000) / f.rate)) % 0x200000000;
      i += f.len;
      found++;
    }
    if (!found && u8.length > 16) {
      throw Object.assign(new Error('Separate audio track uses an unsupported format (AAC, MP3, AC-3 and E-AC-3 can be joined into TS)'), { fatal: true });
    }
    this.nextPts = pts;
    return joinPackets(packets);
  }

  pes(frame, pts, streamId = 0xc0) {
    const hdr = new Uint8Array(14);
    hdr.set([0, 0, 1, streamId]);
    const pesLen = 8 + frame.length;
    hdr[4] = (pesLen >> 8) & 0xff;
    hdr[5] = pesLen & 0xff;
    hdr[6] = 0x80;
    hdr[7] = 0x80; // PTS only
    hdr[8] = 5;
    const hi = Math.floor(pts / 0x40000000); // bits 32..30
    const lo = pts % 0x40000000;             // bits 29..0
    hdr[9] = 0x21 | ((hi & 0x07) << 1);
    hdr[10] = (lo >>> 22) & 0xff;
    hdr[11] = (((lo >>> 15) & 0x7f) << 1) | 1;
    hdr[12] = (lo >>> 7) & 0xff;
    hdr[13] = ((lo & 0x7f) << 1) | 1;
    const payload = new Uint8Array(hdr.length + frame.length);
    payload.set(hdr);
    payload.set(frame, hdr.length);

    const out = [];
    let o = 0;
    let first = true;
    while (o < payload.length) {
      const pk = new Uint8Array(PKT);
      pk[0] = 0x47;
      pk[1] = (first ? 0x40 : 0) | (AUDIO_PID >> 8);
      pk[2] = AUDIO_PID & 0xff;
      const remaining = payload.length - o;
      let p = 4;
      if (remaining < 184) {
        const afLen = 183 - remaining;
        pk[3] = 0x30 | (this.cc & 0x0f);
        pk[4] = afLen;
        if (afLen > 0) { pk[5] = 0x00; pk.fill(0xff, 6, 5 + afLen); }
        p = 5 + afLen;
      } else {
        pk[3] = 0x10 | (this.cc & 0x0f);
      }
      const n = Math.min(PKT - p, remaining);
      pk.set(payload.subarray(o, o + n), p);
      o += n;
      this.cc = (this.cc + 1) & 0x0f;
      first = false;
      out.push(pk);
    }
    return out;
  }
}

// ---- elementary audio frames: returns { len, samples, rate, streamId } or null

const MPEG_RATES = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };
const MPEG_KBPS = {
  v1l1: [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448],
  v1l2: [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384],
  v1l3: [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
  v2l1: [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256],
  v2l23: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160]
};
const AC3_KBPS = [32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384, 448, 512, 576, 640];

export function audioFrame(u8, i) {
  const b0 = u8[i], b1 = u8[i + 1];
  if (b0 === 0xff && (b1 & 0xf0) === 0xf0 && (b1 & 0x06) === 0) { // AAC in ADTS
    const len = ((u8[i + 3] & 0x03) << 11) | (u8[i + 4] << 3) | (u8[i + 5] >> 5);
    const rate = AAC_RATES[(u8[i + 2] >> 2) & 0x0f];
    if (len < 7 || !rate) return null;
    return { len, samples: 1024, rate, streamId: 0xc0 };
  }
  if (b0 === 0xff && (b1 & 0xe0) === 0xe0) { // MPEG audio (MP3 / MP2 / MP1)
    const ver = (b1 >> 3) & 3, layer = (b1 >> 1) & 3;
    const bi = u8[i + 2] >> 4, si = (u8[i + 2] >> 2) & 3, pad = (u8[i + 2] >> 1) & 1;
    if (ver === 1 || layer === 0 || bi === 0 || bi === 15 || si === 3) return null;
    const rate = MPEG_RATES[ver][si];
    const v1 = ver === 3;
    const table = v1 ? (layer === 3 ? MPEG_KBPS.v1l1 : layer === 2 ? MPEG_KBPS.v1l2 : MPEG_KBPS.v1l3)
      : (layer === 3 ? MPEG_KBPS.v2l1 : MPEG_KBPS.v2l23);
    const bps = table[bi] * 1000;
    let len, samples;
    if (layer === 3) { len = (Math.floor((12 * bps) / rate) + pad) * 4; samples = 384; }
    else if (layer === 2 || v1) { len = Math.floor((144 * bps) / rate) + pad; samples = 1152; }
    else { len = Math.floor((72 * bps) / rate) + pad; samples = 576; }
    return len > 4 ? { len, samples, rate, streamId: 0xc0 } : null;
  }
  if (b0 === 0x0b && b1 === 0x77 && i + 6 <= u8.length) { // AC-3 / E-AC-3
    const bsid = u8[i + 5] >> 3;
    if (bsid <= 10) {
      const fscod = u8[i + 4] >> 6, code = u8[i + 4] & 0x3f;
      if (fscod === 3 || code > 37) return null;
      const kbps = AC3_KBPS[code >> 1];
      const words = fscod === 0 ? kbps * 2 : fscod === 2 ? kbps * 3 : Math.floor((kbps * 96000) / 44100) + (code & 1);
      return { len: words * 2, samples: 1536, rate: [48000, 44100, 32000][fscod], streamId: 0xbd };
    }
    if (bsid <= 16) {
      const len = ((((u8[i + 2] & 0x07) << 8) | u8[i + 3]) + 1) * 2;
      const fscod = u8[i + 4] >> 6;
      let rate, blocks;
      if (fscod === 3) { rate = [24000, 22050, 16000][(u8[i + 4] >> 4) & 3]; blocks = 6; }
      else { rate = [48000, 44100, 32000][fscod]; blocks = [1, 2, 3, 6][(u8[i + 4] >> 4) & 3]; }
      return rate ? { len, samples: 256 * blocks, rate, streamId: 0xbd } : null;
    }
  }
  return null;
}

export function id3Timestamp(u8, start, end) {
  const v3 = u8[start + 3] === 3;
  let i = start + 10;
  while (i + 10 <= end) {
    const id = String.fromCharCode(u8[i], u8[i + 1], u8[i + 2], u8[i + 3]);
    const size = v3
      ? ((u8[i + 4] << 24) | (u8[i + 5] << 16) | (u8[i + 6] << 8) | u8[i + 7]) >>> 0
      : (u8[i + 4] << 21) | (u8[i + 5] << 14) | (u8[i + 6] << 7) | u8[i + 7];
    if (!size) break;
    if (id === 'PRIV') {
      const body = u8.subarray(i + 10, i + 10 + size);
      const owner = 'com.apple.streaming.transportStreamTimestamp';
      let ok = body.length >= owner.length + 9;
      for (let k = 0; ok && k < owner.length; k++) ok = body[k] === owner.charCodeAt(k);
      if (ok) {
        const d = body.subarray(owner.length + 1, owner.length + 9);
        const hi = d[3] & 0x01;
        const lo = ((d[4] << 24) | (d[5] << 16) | (d[6] << 8) | d[7]) >>> 0;
        return hi * 0x100000000 + lo;
      }
    }
    i += 10 + size;
  }
  return null;
}

function joinPackets(list) {
  const out = new Uint8Array(list.length * PKT);
  list.forEach((pk, i) => out.set(pk, i * PKT));
  return out;
}

export const TS_AUDIO_PID = AUDIO_PID;
