// Turns pasted text into a list of links. Patterns: photo[01-50].jpg, part[a-f].rar,
// page[0-100:10].pdf (every tenth). Several patterns in one link are all combined.

const PATTERN = /\[(\d+)-(\d+)(?::(\d+))?\]|\[([a-z])-([a-z])\]|\[([A-Z])-([A-Z])\]/;

function values(m) {
  if (m[1] !== undefined) {
    const from = Number(m[1]), to = Number(m[2]), step = Math.max(1, Number(m[3]) || 1);
    // A leading zero asks for a fixed width: [01-10] gives 01, 02 ... 10.
    const width = m[1].length > 1 && m[1][0] === '0' ? m[1].length : 0;
    const dir = from <= to ? 1 : -1;
    const n = Math.floor(Math.abs(to - from) / step) + 1;
    return { n, at: i => String(from + dir * i * step).padStart(width, '0') };
  }
  const a = (m[4] || m[6]).charCodeAt(0), b = (m[5] || m[7]).charCodeAt(0);
  const dir = a <= b ? 1 : -1;
  return { n: Math.abs(b - a) + 1, at: i => String.fromCharCode(a + dir * i) };
}

export function expandPattern(url, limit = 1000) {
  const m = PATTERN.exec(url);
  if (!m) return [url];
  const head = url.slice(0, m.index), tails = expandPattern(url.slice(m.index + m[0].length), limit);
  const { n, at } = values(m);
  const out = [];
  for (let i = 0; i < n && out.length < limit; i++) {
    for (const tail of tails) {
      if (out.length >= limit) break;
      out.push(head + at(i) + tail);
    }
  }
  return out;
}

/** Returns { urls, full } where full says the limit was reached. */
export function linksFromText(text, limit = 1000) {
  const seen = new Set();
  for (const raw of String(text).match(/https?:\/\/[^\s"'<>]+/gi) || []) {
    for (const u of expandPattern(raw.replace(/[),.;]+$/, ''), limit + 1)) {
      let url;
      try { url = new URL(u).href; } catch { continue; }
      seen.add(url);
      if (seen.size > limit) return { urls: [...seen].slice(0, limit), full: true };
    }
  }
  return { urls: [...seen], full: false };
}
