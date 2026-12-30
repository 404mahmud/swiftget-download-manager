// Order of the downloads that still have to start, duplicates and waiting times for retries.

export const isLinedUp = r => r.status === 'waiting' || r.status === 'queued';
export const orderOf = r => r.order ?? r.createdAt ?? 0;
export const byOrder = (a, b) => orderOf(a) - orderOf(b);

/** Downloads that wait for their turn, first one first. */
export const lineUp = recs => [...recs].filter(isLinedUp).sort(byOrder);

/** Moves downloads in the line: to is 'top', 'up', 'down' or 'bottom'. Returns the changed records. */
export function moveInLine(recs, ids, to) {
  const line = lineUp(recs);
  const slots = [];
  for (const r of line) slots.push(slots.length ? Math.max(orderOf(r), slots.at(-1) + 0.001) : orderOf(r));
  const mine = r => ids.includes(r.id);
  let next = [...line];
  if (to === 'top') next = [...line.filter(mine), ...line.filter(r => !mine(r))];
  else if (to === 'bottom') next = [...line.filter(r => !mine(r)), ...line.filter(mine)];
  else {
    // Several selected ones move as they are; at the edge they stay put.
    const step = to === 'up' ? -1 : 1;
    const from = [...next.keys()];
    if (step > 0) from.reverse();
    for (const i of from) {
      const j = i + step;
      if (mine(next[i]) && next[j] && !mine(next[j])) [next[i], next[j]] = [next[j], next[i]];
    }
  }
  const changed = [];
  next.forEach((r, i) => { if (orderOf(r) !== slots[i]) { r.order = slots[i]; changed.push(r); } });
  return changed;
}

const plain = url => String(url || '').replace(/#.*$/, '');

/** An entry for the same file: the same address, or the same name and size. */
export function findDuplicate(recs, { url, filename, size }) {
  const want = plain(url);
  const hits = [...recs].filter(r => {
    if (r.hls && r.hls.live) return false;
    const other = size && r.size && r.type === 'http' && r.size !== size; // the address now has another file
    if (plain(r.url) === want) return !other;
    return !!size && size > 1e6 && r.size === size && r.filename === filename;
  });
  // A finished one is the most useful answer, then the newest.
  return hits.sort((a, b) => (b.status === 'completed') - (a.status === 'completed') || b.createdAt - a.createdAt)[0] || null;
}

const WAITS = [1, 2, 5, 10, 20, 30]; // minutes, the last one repeats
export const MAX_RETRIES = 12;       // about four hours

/** Minutes until the next automatic attempt, or null when it is time to give up. */
export function retryWait(tries) {
  return tries >= MAX_RETRIES ? null : WAITS[Math.min(tries, WAITS.length - 1)];
}
