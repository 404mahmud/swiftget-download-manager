// SHA-256, SHA-1 and MD5 computed piece by piece: the browser's own crypto.subtle
// needs the whole file in memory at once.

const rotl = (x, n) => (x << n) | (x >>> (32 - n));
const rotr = (x, n) => (x >>> n) | (x << (32 - n));

const primes = n => { const out = []; for (let i = 2; out.length < n; i++) if (out.every(p => i % p)) out.push(i); return out; };
const frac = x => Math.floor((x - Math.floor(x)) * 0x100000000) | 0;
const K256 = Int32Array.from(primes(64), p => frac(Math.cbrt(p)));
const KMD5 = Int32Array.from({ length: 64 }, (_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000) | 0);
const SMD5 = [[7, 12, 17, 22], [5, 9, 14, 20], [4, 11, 16, 23], [6, 10, 15, 21]];

const W = new Int32Array(80);

const ALGOS = {
  'SHA-256': {
    init: () => Int32Array.from(primes(8), p => frac(Math.sqrt(p))),
    little: false,
    block(h, dv, p) {
      for (let i = 0; i < 16; i++) W[i] = dv.getInt32(p + i * 4);
      for (let i = 16; i < 64; i++) {
        const a = W[i - 15], b = W[i - 2];
        W[i] = (W[i - 16] + (rotr(a, 7) ^ rotr(a, 18) ^ (a >>> 3)) + W[i - 7] + (rotr(b, 17) ^ rotr(b, 19) ^ (b >>> 10))) | 0;
      }
      let [a, b, c, d, e, f, g, x] = h;
      for (let i = 0; i < 64; i++) {
        const t1 = (x + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + K256[i] + W[i]) | 0;
        const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) | 0;
        x = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
      }
      h[0] += a; h[1] += b; h[2] += c; h[3] += d; h[4] += e; h[5] += f; h[6] += g; h[7] += x;
    }
  },
  'SHA-1': {
    init: () => Int32Array.of(0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0),
    little: false,
    block(h, dv, p) {
      for (let i = 0; i < 16; i++) W[i] = dv.getInt32(p + i * 4);
      for (let i = 16; i < 80; i++) W[i] = rotl(W[i - 3] ^ W[i - 8] ^ W[i - 14] ^ W[i - 16], 1);
      let [a, b, c, d, e] = h;
      for (let i = 0; i < 80; i++) {
        const f = i < 20 ? ((b & c) | (~b & d)) + 0x5a827999 : i < 40 ? (b ^ c ^ d) + 0x6ed9eba1
          : i < 60 ? ((b & c) | (b & d) | (c & d)) + 0x8f1bbcdc : (b ^ c ^ d) + 0xca62c1d6;
        const t = (rotl(a, 5) + f + e + W[i]) | 0;
        e = d; d = c; c = rotl(b, 30); b = a; a = t;
      }
      h[0] += a; h[1] += b; h[2] += c; h[3] += d; h[4] += e;
    }
  },
  MD5: {
    init: () => Int32Array.of(0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476),
    little: true,
    block(h, dv, p) {
      for (let i = 0; i < 16; i++) W[i] = dv.getInt32(p + i * 4, true);
      let [a, b, c, d] = h;
      for (let i = 0; i < 64; i++) {
        const r = i >> 4;
        const f = r === 0 ? (b & c) | (~b & d) : r === 1 ? (d & b) | (~d & c) : r === 2 ? b ^ c ^ d : c ^ (b | ~d);
        const g = r === 0 ? i : r === 1 ? (5 * i + 1) % 16 : r === 2 ? (3 * i + 5) % 16 : (7 * i) % 16;
        const t = (a + f + KMD5[i] + W[g]) | 0;
        a = d; d = c; c = b; b = (b + rotl(t, SMD5[r][i % 4])) | 0;
      }
      h[0] += a; h[1] += b; h[2] += c; h[3] += d;
    }
  }
};

export class Hasher {
  constructor(algo = 'SHA-256') {
    this.algo = ALGOS[algo];
    this.h = this.algo.init();
    this.rest = new Uint8Array(0);
    this.length = 0;
  }

  update(u8) {
    this.length += u8.length;
    if (this.rest.length) {
      const joined = new Uint8Array(this.rest.length + u8.length);
      joined.set(this.rest); joined.set(u8, this.rest.length);
      u8 = joined;
    }
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    let p = 0;
    for (; p + 64 <= u8.length; p += 64) this.algo.block(this.h, dv, p);
    this.rest = u8.slice(p);
    return this;
  }

  hex() {
    const { little } = this.algo;
    const bits = BigInt(this.length) * 8n;
    const pad = new Uint8Array(((this.rest.length < 56 ? 64 : 128) - this.rest.length));
    pad[0] = 0x80;
    new DataView(pad.buffer).setBigUint64(pad.length - 8, bits, little);
    this.update(pad);
    const out = new DataView(new ArrayBuffer(this.h.length * 4));
    this.h.forEach((x, i) => out.setInt32(i * 4, x, little));
    return [...new Uint8Array(out.buffer)].map(b => b.toString(16).padStart(2, '0')).join('');
  }
}

/** Hashes a File or Blob. onProgress gets a value from 0 to 1. */
export async function hashBlob(blob, algo = 'SHA-256', onProgress = () => {}) {
  const h = new Hasher(algo);
  const step = 8 << 20;
  for (let at = 0; at < blob.size; at += step) {
    h.update(new Uint8Array(await blob.slice(at, at + step).arrayBuffer()));
    onProgress(Math.min(1, (at + step) / blob.size));
  }
  return h.hex();
}

/** Reads a pasted checksum: { algo, hex }, null when it is not one. */
export function parseChecksum(text) {
  const hex = (String(text || '').match(/\b[0-9a-f]{32,}\b/i) || [''])[0].toLowerCase();
  const algo = { 64: 'SHA-256', 40: 'SHA-1', 32: 'MD5' }[hex.length];
  return algo ? { algo, hex } : null;
}
