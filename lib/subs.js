// WebVTT subtitles from HLS/DASH streams: track choice and joining segments.

/**
 * Which subtitle tracks to save.
 * choice: undefined = automatic, 'none', 'all', or one track's id.
 * Automatic picks the track in the browser's language, else the stream's default,
 * and only when automatic subtitles are turned on.
 */
export function pickSubtitles(tracks, choice, auto = true, uiLang = '') {
  if (!tracks || !tracks.length || choice === 'none' || choice === null) return [];
  if (choice === 'all') return tracks.slice();
  if (choice !== undefined) return tracks.filter(t => t.id === choice);
  if (!auto) return [];
  const lang = String(uiLang || '').toLowerCase().split('-')[0];
  const byLang = lang && tracks.find(t => String(t.lang || '').toLowerCase().split('-')[0] === lang && !t.forced);
  const def = tracks.find(t => t.isDefault && !t.forced);
  const one = byLang || def;
  return one ? [one] : [];
}

const TIME = /(?:(\d+):)?(\d{1,2}):(\d{2})[.,](\d{3})/;

function toSec(m) {
  return (Number(m[1] || 0) * 3600) + Number(m[2]) * 60 + Number(m[3]) + Number(m[4]) / 1000;
}

function fmt(sec) {
  sec = Math.max(0, sec);
  const ms = Math.round(sec * 1000);
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  const s = Math.floor((ms % 60000) / 1000);
  const r = ms % 1000;
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${p(h)}:${p(m)}:${p(s)}.${p(r, 3)}`;
}

/**
 * Joins WebVTT segment files into one file. Each segment's X-TIMESTAMP-MAP
 * (HLS) is applied so all cue times line up with the start of the video.
 * Cues repeated across segment boundaries are kept once.
 */
export function joinVtt(texts) {
  let base = null;
  const cues = [];
  const seen = new Set();
  const styles = [];
  for (const raw of texts) {
    const text = String(raw || '').replace(/^﻿/, '').replace(/\r\n?/g, '\n');
    if (!/^WEBVTT/.test(text.trimStart())) continue;
    const blocks = text.trim().split(/\n{2,}/);
    const header = blocks.shift();
    let shift = 0;
    const map = /X-TIMESTAMP-MAP=([^\n]+)/.exec(header);
    if (map) {
      const mpegts = /MPEGTS:(\d+)/.exec(map[1]);
      const local = TIME.exec(map[1]);
      if (mpegts) {
        const offset = Number(mpegts[1]) / 90000 - (local ? toSec(local) : 0);
        if (base === null) base = offset;
        shift = offset - base;
      }
    }
    for (const b of blocks) {
      if (/^(NOTE|REGION)\b/.test(b)) continue;
      if (/^STYLE\b/.test(b)) { if (!styles.includes(b)) styles.push(b); continue; }
      const lines = b.split('\n');
      const ti = lines.findIndex(l => l.includes('-->'));
      if (ti < 0) continue;
      const [a, rest] = lines[ti].split('-->');
      const ma = TIME.exec(a), mb = TIME.exec(rest);
      if (!ma || !mb) continue;
      const settings = rest.replace(TIME, '').trim();
      const start = toSec(ma) + shift, end = toSec(mb) + shift;
      const body = lines.slice(ti + 1).join('\n');
      const key = `${start.toFixed(3)}|${end.toFixed(3)}|${body}`;
      if (seen.has(key)) continue;
      seen.add(key);
      cues.push({ start, end, settings, body, id: ti > 0 ? lines.slice(0, ti).join('\n') : '' });
    }
  }
  cues.sort((x, y) => x.start - y.start);
  const out = ['WEBVTT', '', ...styles.flatMap(s => [s, ''])];
  for (const c of cues) {
    if (c.id) out.push(c.id);
    out.push(`${fmt(c.start)} --> ${fmt(c.end)}${c.settings ? ' ' + c.settings : ''}`, c.body, '');
  }
  return { text: out.join('\n'), cues: cues.length, list: cues };
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', nbsp: '\u00a0', lrm: '\u200e', rlm: '\u200f' };

/** The cues from joinVtt() as an .srt file: more players know it, but it has no positions or colours. */
export function toSrt(cues) {
  const time = s => fmt(s).replace('.', ',');
  const out = [];
  for (const c of cues) {
    const body = c.body.replace(/<(?!\/?[biu]>)[^>]*>/g, '')
      .replace(/&(\w+);/g, (m, k) => ENTITIES[k] ?? m)
      .split('\n').map(l => l.trimEnd()).filter(Boolean).join('\n');
    if (body) out.push(`${out.length + 1}\n${time(c.start)} --> ${time(c.end)}\n${body}\n`);
  }
  return out.join('\n');
}

export function subtitleLabel(t) {
  return [t.name, t.lang && t.lang !== t.name ? t.lang : '', t.forced ? 'forced' : ''].filter(Boolean).join(' · ') || 'Subtitles';
}
