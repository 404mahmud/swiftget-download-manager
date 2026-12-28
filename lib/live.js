// Live stream recording: decides which segments to fetch as a playlist keeps
// changing, and keeps the output clock continuous. No network or disk here.

const EPS = 0.05; // seconds; rounding in manifests

/** Newest part of a live window: the last few segments, starting together on both tracks. */
function newest(tracks) {
  const v = tracks.v && tracks.v.length ? tracks.v : tracks.a;
  const pick = v.slice(-3);
  // One piece extra: the sound listed can be ahead of the picture. The surplus is trimmed when writing.
  const span = pick.reduce((s, x) => s + x.duration, 0) + Math.max(...pick.map(x => x.duration));
  const out = {};
  for (const [name, list] of Object.entries(tracks)) {
    if (list === v) { out[name] = pick; continue; }
    if (pick[0].at !== undefined) { out[name] = list.filter(s => s.at + s.duration > pick[0].at + EPS); continue; }
    // No common clock in HLS playlists: count back from the end.
    let i = list.length, sum = 0;
    while (i > 0 && sum < span - EPS) sum += list[--i].duration;
    out[name] = list.slice(i);
  }
  return out;
}

/**
 * Follows the playlists. Each listed segment has `pos`, a number that only grows
 * (sequence number or time), `next` (the pos expected after it), `step` (their
 * difference) and `gen`, which changes when the stream's own clock restarts.
 */
export class LiveCursor {
  constructor(saved = {}) {
    this.last = { ...(saved.last || {}) };   // track -> { pos, next } of the last segment handed out
    this.epoch = saved.epoch || 0;           // grows when recording resumes after a hole
    this.clock = {};                         // track -> seconds handed out, to interleave tracks
  }

  /** tracks: { v: [...], a: [...] }. Returns { jobs, missed } with only the new segments, in write order. */
  take(tracks, { fromStart = false } = {}) {
    const names = Object.keys(tracks).filter(n => tracks[n].length);
    if (!names.length) return { jobs: [], missed: 0 };
    const first = names.every(n => this.last[n] === undefined);
    let fresh = {};
    let missed = 0;
    if (first) {
      if (names.length < Object.keys(tracks).length) return { jobs: [], missed: 0 }; // wait for both tracks
      fresh = fromStart ? tracks : newest(tracks);
    } else {
      let holes = 0;
      for (const n of names) {
        const list = tracks[n];
        const end = list[list.length - 1];
        // The numbering went far backwards: the broadcaster restarted the stream.
        const last = this.last[n];
        const restarted = !!last && end.pos < last.pos - Math.max(10, list.length) * end.step;
        fresh[n] = restarted || !last ? list : list.filter(s => s.pos > last.pos + s.step * 0.1);
        if (!fresh[n].length || !last) continue;
        const lost = restarted ? 1 : Math.round((fresh[n][0].pos - last.next) / fresh[n][0].step);
        if (lost > 0) { holes++; if (!restarted) missed += lost; }
      }
      // Close the hole, but only when every track has it; otherwise sound would drift.
      if (holes && holes === names.length) this.epoch++;
    }
    const jobs = [];
    for (const [track, list] of Object.entries(fresh)) {
      let t = this.clock[track] ?? Math.max(0, ...Object.values(this.clock));
      for (const s of list) {
        jobs.push({ ...s, track, gen: `${this.epoch}/${s.gen}`, time: t });
        t += s.duration;
        this.last[track] = { pos: s.pos, next: s.next };
      }
      this.clock[track] = t;
    }
    jobs.sort((a, b) => a.time - b.time || (a.track === b.track ? 0 : a.track === 'v' ? -1 : 1));
    return { jobs, missed };
  }
}

/**
 * Keeps output timestamps continuous: the first segment of a new `gen` is placed
 * right after what was written so far, and the other track moves by the same amount,
 * so picture and sound stay together. Times are in seconds.
 */
export class LiveClock {
  constructor(saved = {}) {
    this.offsets = { ...(saved.offsets || {}) }; // gen -> seconds to subtract
    this.ends = { ...(saved.ends || {}) };       // track -> end of its output so far
  }

  get end() { return Math.max(0, ...Object.values(this.ends)); }

  /** Nothing placed yet: the start has to be found over all tracks. */
  get empty() { return !Object.keys(this.ends).length; }

  has(gen) { return this.offsets[gen] !== undefined; }

  /** start: where the first segment of this gen begins. It goes after both tracks, so neither runs backwards. */
  begin(gen, start) {
    this.offsets[gen] = start - this.end;
    const keep = Object.keys(this.offsets).slice(-3);
    this.offsets = Object.fromEntries(keep.map(k => [k, this.offsets[k]]));
  }

  offset(gen) { return this.offsets[gen] || 0; }

  wrote(gen, track, end) { this.ends[track] = Math.max(this.ends[track] || 0, end - this.offset(gen)); }

  state() { return { offsets: { ...this.offsets }, ends: { ...this.ends } }; }
}
