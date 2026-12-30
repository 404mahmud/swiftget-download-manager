// Scheduler date logic. Runs in London time to cover daylight-saving changes.
process.env.TZ = 'Europe/London';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const { currentWindow, nextStart, nextChange, describeSchedule, speedLimitAt, nextSpeedChange } = await import(pathToFileURL(path.join(process.argv[2], 'lib/schedule.js')).href);
let failures = 0;
const check = (n, ok, x = '') => { console.log(`${ok ? 'PASS' : 'FAIL'} ${n} ${x}`); if (!ok) failures++; };
const S = o => ({ schedule: true, schedStart: '23:00', schedStopOn: true, schedStop: '07:00', schedDays: [0, 1, 2, 3, 4, 5, 6], ...o });
const T = (...a) => new Date(...a).getTime();
const same = (a, b) => a === b;

let w = currentWindow(S(), T(2026, 5, 10, 23, 30));
check('overnight: before midnight', w && same(w.start, T(2026, 5, 10, 23)) && same(w.end, T(2026, 5, 11, 7)));
w = currentWindow(S(), T(2026, 5, 11, 3));
check('overnight: after midnight is the same window', w && same(w.start, T(2026, 5, 10, 23)));
check('stop minute is outside, start minute inside', !currentWindow(S(), T(2026, 5, 11, 7)) && !!currentWindow(S(), T(2026, 5, 11, 23)));
check('daytime: next change is the start', same(nextChange(S(), T(2026, 5, 11, 12)), T(2026, 5, 11, 23)));
check('while running: next change is the stop', same(nextChange(S(), T(2026, 5, 11, 1)), T(2026, 5, 11, 7)));
// 10 June 2026 is a Wednesday.
const wed = S({ schedDays: [3] });
check('day means the start day: Thu 03:00 belongs to Wed', !!currentWindow(wed, T(2026, 5, 11, 3)) && !currentWindow(wed, T(2026, 5, 10, 3)));
check('next start skips to next week', same(nextStart(wed, T(2026, 5, 10, 23, 1)), T(2026, 5, 17, 23)));
const noStop = S({ schedStopOn: false });
check('no stop time: caught up for 12 hours, never stopped', !!currentWindow(noStop, T(2026, 5, 11, 10)) && !currentWindow(noStop, T(2026, 5, 11, 11)) && same(nextChange(noStop, T(2026, 5, 11, 1)), T(2026, 5, 11, 23)));
check('no days or off: nothing scheduled', nextChange(S({ schedDays: [] }), T(2026, 5, 11)) === null && currentWindow(S({ schedule: false }), T(2026, 5, 11, 1)) === null && nextChange(S({ schedule: false })) === null);
check('bad time ignored', nextChange(S({ schedStart: '' }), T(2026, 5, 11)) === null && nextChange(S({ schedStop: '99:99' }), T(2026, 5, 11)) === null);
w = currentWindow(S({ schedStart: '09:00', schedStop: '17:00' }), T(2026, 5, 11, 12));
check('same-day window', w && w.end - w.start === 8 * 3600e3);
// Clocks go forward 29 March 2026 and back 25 October 2026.
w = currentWindow(S(), T(2026, 2, 29, 5));
check('spring clock change: still ends at 07:00 (7 h)', w && new Date(w.end).getHours() === 7 && w.end - w.start === 7 * 3600e3);
w = currentWindow(S(), T(2026, 9, 25, 5));
check('autumn clock change: still ends at 07:00 (9 h)', w && new Date(w.end).getHours() === 7 && w.end - w.start === 9 * 3600e3);
check('description', /^starts today/.test(describeSchedule(S(), T(2026, 5, 11, 12))) && /^running, stops tomorrow/.test(describeSchedule(S(), T(2026, 5, 11, 23, 5))) && describeSchedule(S({ schedDays: [] })) === 'no days selected');
const L = { speedLimitKB: 900, speedSched: true, speedFrom: '09:00', speedTo: '18:00', speedSchedKB: 300 };
check('speed limit by the hour', speedLimitAt(L, T(2026, 5, 11, 12)) === 300 && speedLimitAt(L, T(2026, 5, 11, 20)) === 900 && speedLimitAt({ ...L, speedSchedKB: 0 }, T(2026, 5, 11, 12)) === 0 && speedLimitAt({ ...L, speedSched: false }, T(2026, 5, 11, 12)) === 900);
check('speed limit: next change', same(nextSpeedChange(L, T(2026, 5, 11, 12)), T(2026, 5, 11, 18)) && same(nextSpeedChange(L, T(2026, 5, 11, 20)), T(2026, 5, 12, 9)) && nextSpeedChange({ ...L, speedSched: false }) === null);
check('speed limit over midnight', speedLimitAt({ ...L, speedFrom: '22:00', speedTo: '06:00' }, T(2026, 5, 11, 3)) === 300);
console.log(failures ? `${failures} FAILED` : 'ALL PASSED');
process.exit(failures ? 1 : 0);
