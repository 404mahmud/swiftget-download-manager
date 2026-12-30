// When the download queue should run. Pure date logic, in the computer's local time.

import { t, language } from './i18n.js';

export const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const NO_STOP_HOURS = 12; // without a stop time: how late a missed start is still caught up

function minutes(hhmm) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm || '');
  return m && +m[1] < 24 && +m[2] < 60 ? +m[1] * 60 + +m[2] : null;
}

// Built from calendar fields, so daylight-saving changes keep the wall-clock time.
function at(now, dayOffset, mins) {
  const d = new Date(now);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + dayOffset, Math.floor(mins / 60), mins % 60);
}

function windowFrom(s, now, dayOffset) {
  const start = minutes(s.schedStart);
  const stop = s.schedStopOn ? minutes(s.schedStop) : null;
  if (!s.schedule || start === null || (s.schedStopOn && stop === null)) return null;
  const from = at(now, dayOffset, start);
  if (!(s.schedDays || []).includes(from.getDay())) return null;
  // A stop time at or before the start time means the next day (23:00 to 07:00).
  const to = stop === null ? from.getTime() + NO_STOP_HOURS * 3600e3 : at(now, dayOffset + (stop <= start ? 1 : 0), stop).getTime();
  return { start: from.getTime(), end: to, stops: stop !== null };
}

/** The scheduled window that `now` falls into, or null. */
export function currentWindow(s, now = Date.now()) {
  for (const day of [0, -1]) {
    const w = windowFrom(s, now, day);
    if (w && w.start <= now && now < w.end) return w;
  }
  return null;
}

/** Start time of the next window after `now`, or null. */
export function nextStart(s, now = Date.now()) {
  for (let day = 0; day <= 7; day++) {
    const w = windowFrom(s, now, day);
    if (w && w.start > now) return w.start;
  }
  return null;
}

/** When something next has to happen (a start or a stop), or null. */
export function nextChange(s, now = Date.now()) {
  const w = currentWindow(s, now);
  const times = [nextStart(s, now), w && w.stops ? w.end : null].filter(t => t !== null);
  return times.length ? Math.min(...times) : null;
}

// ---- another speed limit at certain hours

const speedWindow = s => ({ schedule: true, schedStart: s.speedFrom, schedStop: s.speedTo, schedStopOn: true, schedDays: [0, 1, 2, 3, 4, 5, 6] });

/** The speed limit (KB/s, 0 = none) that counts at this moment. */
export function speedLimitAt(s, now = Date.now()) {
  return s.speedSched && currentWindow(speedWindow(s), now) ? s.speedSchedKB || 0 : s.speedLimitKB || 0;
}

/** When the speed limit changes next, or null. */
export function nextSpeedChange(s, now = Date.now()) {
  return s.speedSched ? nextChange(speedWindow(s), now) : null;
}

function when(moment, now) {
  const time = new Date(moment).toLocaleTimeString(language() === 'en' ? [] : language(), { hour: '2-digit', minute: '2-digit' });
  const days = Math.round((at(moment, 0, 0) - at(now, 0, 0)) / 86400e3);
  return `${t(days === 0 ? 'today' : days === 1 ? 'tomorrow' : DAY_NAMES[new Date(moment).getDay()])} ${time}`;
}

export function describeSchedule(s, now = Date.now()) {
  if (!s.schedule) return '';
  const w = currentWindow(s, now);
  if (w && w.stops) return t('running, stops {time}', { time: when(w.end, now) });
  const n = nextStart(s, now);
  return n === null ? t('no days selected') : t('starts {time}', { time: when(n, now) });
}
