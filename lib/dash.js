// MPEG-DASH manifest (.mpd) parser: on-demand (static) manifests with
// SegmentTemplate (+SegmentTimeline), SegmentList or SegmentBase (sidx), and
// live (dynamic) manifests with SegmentTemplate.

export function parseDuration(s) {
  if (!s) return 0;
  const m = /^P(?:(\d+(?:\.\d+)?)Y)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(s.trim());
  if (!m) return 0;
  const n = i => parseFloat(m[i] || 0);
  return n(1) * 31536000 + n(2) * 2592000 + n(3) * 86400 + n(4) * 3600 + n(5) * 60 + n(6);
}

function kids(el, tag) {
  return el ? [...el.children].filter(c => c.localName === tag) : [];
}

function kid(el, tag) {
  return kids(el, tag)[0] || null;
}

function resolve(u, base) {
  try { return new URL(u, base).href; } catch { return u; }
}

function baseOf(el, parentBase) {
  const b = kid(el, 'BaseURL');
  return b && b.textContent.trim() ? resolve(b.textContent.trim(), parentBase) : parentBase;
}

function range(str) {
  if (!str) return null;
  const [a, b] = str.split('-').map(Number);
  return { offset: a, length: b - a + 1 };
}

// Merge SegmentTemplate attributes from Period -> AdaptationSet -> Representation.
function template(levels) {
  let out = null;
  for (const el of levels) {
    const t = kid(el, 'SegmentTemplate');
    if (!t) continue;
    out = out || {};
    for (const a of t.attributes) out[a.name] = a.value;
    const tl = kid(t, 'SegmentTimeline');
    if (tl) {
      out.timeline = kids(tl, 'S').map(s => ({
        t: s.hasAttribute('t') ? Number(s.getAttribute('t')) : null,
        d: Number(s.getAttribute('d')),
        r: s.hasAttribute('r') ? Number(s.getAttribute('r')) : 0
      }));
    }
  }
  return out;
}

function segmentList(levels) {
  for (const el of [...levels].reverse()) {
    const l = kid(el, 'SegmentList');
    if (!l) continue;
    const init = kid(l, 'Initialization');
    return {
      timescale: Number(l.getAttribute('timescale') || 1),
      duration: Number(l.getAttribute('duration') || 0),
      init: init ? { url: init.getAttribute('sourceURL'), range: init.getAttribute('range') } : null,
      segments: kids(l, 'SegmentURL').map(s => ({ url: s.getAttribute('media'), range: s.getAttribute('mediaRange') }))
    };
  }
  return null;
}

function segmentBase(levels) {
  for (const el of [...levels].reverse()) {
    const b = kid(el, 'SegmentBase');
    if (!b) continue;
    const init = kid(b, 'Initialization');
    return { indexRange: b.getAttribute('indexRange'), initRange: init ? init.getAttribute('range') : null };
  }
  return null;
}

function kindOf(as, rep) {
  const ct = as.getAttribute('contentType') || '';
  const mime = rep.getAttribute('mimeType') || as.getAttribute('mimeType') || '';
  const codecs = rep.getAttribute('codecs') || as.getAttribute('codecs') || '';
  if (/vtt/i.test(mime)) return 'text';
  if (ct === 'video' || mime.startsWith('video')) return 'video';
  if (ct === 'audio' || mime.startsWith('audio')) return 'audio';
  if (/avc|hev|hvc|vp0?9|av01/i.test(codecs)) return 'video';
  if (/mp4a|opus|ac-3|ec-3|flac/i.test(codecs)) return 'audio';
  return 'other';
}

export function describeRep(r) {
  if (r.kind === 'text') return [r.name, r.lang && r.lang !== r.name ? r.lang : ''].filter(Boolean).join(' · ') || 'Subtitles';
  if (r.kind === 'video') {
    return [r.height ? `${r.height}p` : '', r.bandwidth ? `${(r.bandwidth / 1e6).toFixed(2)} Mbps` : '', (r.codecs || '').split('.')[0]]
      .filter(Boolean).join(' · ');
  }
  return [r.lang || '', r.bandwidth ? `${Math.round(r.bandwidth / 1000)} kbps` : '', (r.codecs || '').split('.')[0]]
    .filter(Boolean).join(' · ') || 'Audio';
}

export function parseMpd(text, url, Parser = globalThis.DOMParser) {
  const doc = new Parser().parseFromString(text, 'application/xml');
  const mpd = doc.documentElement;
  if (!mpd || mpd.localName !== 'MPD') throw new Error('Not a DASH manifest');
  const live = mpd.getAttribute('type') === 'dynamic';
  const drm = doc.getElementsByTagNameNS('*', 'ContentProtection').length > 0;
  const total = parseDuration(mpd.getAttribute('mediaPresentationDuration'));
  const periods = kids(mpd, 'Period');
  if (!periods.length) throw new Error('Manifest has no Period');
  const mpdBase = baseOf(mpd, url);

  // Periods follow each other (programme, ad break, ...), each with its own clock.
  let at = 0;
  const list = periods.map(p => {
    if (p.hasAttribute('start')) at = parseDuration(p.getAttribute('start'));
    const parsed = { id: p.getAttribute('id') || `@${at}`, start: at, ...parsePeriod(p, mpdBase, 0) };
    at += parsed.duration;
    return parsed;
  });
  list.forEach((p, i) => {
    if (p.duration) return;
    const end = list[i + 1] ? list[i + 1].start : live ? 0 : total;
    p.duration = Math.max(0, end - p.start);
  });
  if (!live) return { live, drm, ...list[0], periods: list };
  // The newest period may be listed before all its tracks are, so take the newest complete one.
  const tracks = p => (p.videos.length ? 2 : 0) + (p.audios.length ? 1 : 0);
  const most = Math.max(...list.map(tracks));
  const main = [...list].reverse().find(p => tracks(p) === most);
  return {
    live, drm, ...main, periods: list,
    window: parseDuration(mpd.getAttribute('timeShiftBufferDepth')),
    refresh: parseDuration(mpd.getAttribute('minimumUpdatePeriod')),
    availableFrom: Date.parse(mpd.getAttribute('availabilityStartTime') || '') / 1000 || 0
  };
}

function parsePeriod(period, mpdBase, total) {
  const periodDuration = parseDuration(period.getAttribute('duration')) || total;
  const periodBase = baseOf(period, mpdBase);

  const reps = [];
  for (const as of kids(period, 'AdaptationSet')) {
    const asBase = baseOf(as, periodBase);
    for (const rep of kids(as, 'Representation')) {
      const kind = kindOf(as, rep);
      if (kind === 'other') continue;
      const levels = [period, as, rep];
      reps.push({
        id: rep.getAttribute('id') || String(reps.length),
        kind,
        bandwidth: Number(rep.getAttribute('bandwidth') || 0),
        width: Number(rep.getAttribute('width') || as.getAttribute('width') || 0),
        height: Number(rep.getAttribute('height') || as.getAttribute('height') || 0),
        codecs: rep.getAttribute('codecs') || as.getAttribute('codecs') || '',
        mimeType: rep.getAttribute('mimeType') || as.getAttribute('mimeType') || '',
        lang: as.getAttribute('lang') || '',
        base: baseOf(rep, asBase),
        tmpl: template(levels),
        list: segmentList(levels),
        segBase: segmentBase(levels),
        ...(kind === 'text' ? {
          name: (kid(rep, 'Label') || kid(as, 'Label') || {}).textContent || as.getAttribute('label') || '',
          isDefault: [...kids(as, 'Role')].some(r => /^(main|subtitle)$/.test(r.getAttribute('value') || '')),
          forced: [...kids(as, 'Role')].some(r => r.getAttribute('value') === 'forced-subtitle')
        } : {})
      });
    }
  }
  reps.forEach(r => { r.label = describeRep(r); });
  const byBw = (a, b) => b.bandwidth - a.bandwidth;
  return {
    duration: periodDuration,
    videos: reps.filter(r => r.kind === 'video').sort(byBw),
    audios: reps.filter(r => r.kind === 'audio').sort(byBw),
    subs: reps.filter(r => r.kind === 'text')
  };
}

/**
 * Segments of a live representation available at `now` (server time, seconds):
 *   { init, segments: [{ url, range, time, duration }] }, time counted from the period start.
 */
export function liveSegments(rep, period, mpd, now) {
  const t = rep.tmpl;
  if (!t || !t.media) throw Object.assign(new Error('This live DASH stream uses a segment layout SwiftGet cannot record'), { fatal: true });
  const elapsed = now - mpd.availableFrom - period.start;
  const until = period.duration ? Math.min(elapsed, period.duration) : elapsed;
  if (t.timeline) {
    const { init, segments } = segmentsFor(rep, until);
    // An open-ended list ("repeat until now") may include the one still being made.
    const open = t.timeline[t.timeline.length - 1].r < 0;
    return { init, segments: open ? segments.filter(s => s.time + s.duration <= until + 0.01) : segments };
  }
  const timescale = Number(t.timescale || 1);
  const dur = Number(t.duration) / timescale;
  if (!dur) throw new Error('DASH template has no segment duration');
  const first = Number(t.startNumber ?? 1);
  // A segment can be fetched once it is complete.
  const count = period.duration && elapsed >= period.duration ? Math.ceil(period.duration / dur - 1e-6) : Math.floor(until / dur);
  const from = mpd.window ? Math.max(0, Math.floor((elapsed - mpd.window) / dur)) : Math.max(0, count - 20);
  const segments = [];
  for (let i = from; i < count; i++) {
    segments.push({ url: resolve(fill(t.media, rep, { Number: first + i, Time: Math.round(i * Number(t.duration)) }), rep.base), range: null, time: i * dur, duration: dur });
  }
  const init = t.initialization ? { url: resolve(fill(t.initialization, rep, {}), rep.base), range: null } : null;
  return { init, segments };
}

function fill(tpl, rep, vars) {
  return tpl.replace(/\$(RepresentationID|Bandwidth|Number|Time)(%0(\d+)d)?\$|\$\$/g, (m, name, _f, width) => {
    if (m === '$$') return '$';
    let v = name === 'RepresentationID' ? rep.id : name === 'Bandwidth' ? rep.bandwidth : vars[name];
    v = String(v ?? '');
    return width ? v.padStart(Number(width), '0') : v;
  });
}

/**
 * Lists what to fetch for one representation:
 *   { init: {url, range}|null, segments: [{url, range, time}], sidx: {url, range}|null }
 * `sidx` is set for SegmentBase streams; the caller fetches it and calls parseSidx.
 */
export function segmentsFor(rep, periodDuration) {
  if (rep.tmpl && rep.tmpl.media) {
    const t = rep.tmpl;
    const timescale = Number(t.timescale || 1);
    const start = Number(t.startNumber ?? 1);
    const pto = Number(t.presentationTimeOffset || 0);
    const segments = [];
    if (t.timeline) {
      let cur = 0, n = start;
      const end = periodDuration * timescale + pto;
      for (let i = 0; i < t.timeline.length; i++) {
        const s = t.timeline[i];
        if (s.t !== null) cur = s.t;
        let repeat = s.r;
        if (repeat < 0) {
          const next = t.timeline[i + 1];
          const until = next && next.t !== null ? next.t : end;
          repeat = Math.max(0, Math.ceil((until - cur) / s.d) - 1);
        }
        for (let k = 0; k <= repeat; k++) {
          segments.push({ url: resolve(fill(t.media, rep, { Number: n, Time: cur }), rep.base), range: null, time: (cur - pto) / timescale, duration: s.d / timescale });
          cur += s.d;
          n++;
        }
      }
    } else {
      const dur = Number(t.duration) / timescale;
      if (!dur) throw new Error('DASH template has no segment duration');
      const count = Math.max(1, Math.ceil(periodDuration / dur - 1e-6));
      for (let i = 0; i < count; i++) {
        segments.push({ url: resolve(fill(t.media, rep, { Number: start + i, Time: Math.round(i * Number(t.duration)) }), rep.base), range: null, time: i * dur, duration: dur });
      }
    }
    const init = t.initialization ? { url: resolve(fill(t.initialization, rep, {}), rep.base), range: null } : null;
    return { init, segments, sidx: null };
  }
  if (rep.list) {
    const l = rep.list;
    const dur = l.duration / l.timescale;
    return {
      init: l.init ? { url: resolve(l.init.url || '', rep.base), range: range(l.init.range) } : null,
      segments: l.segments.map((s, i) => ({ url: resolve(s.url || '', rep.base), range: range(s.range), time: i * dur, duration: dur })),
      sidx: null
    };
  }
  if (rep.segBase && rep.segBase.indexRange) {
    const idx = range(rep.segBase.indexRange);
    const init = rep.segBase.initRange ? range(rep.segBase.initRange) : { offset: 0, length: idx.offset };
    return { init: { url: rep.base, range: init }, segments: [], sidx: { url: rep.base, range: idx } };
  }
  // A plain file per representation.
  return { init: null, segments: [{ url: rep.base, range: null, time: 0 }], sidx: null, single: true };
}
