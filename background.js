// SwiftGet service worker: capture, queue/scheduler, persistence, video grabber,
// context menus and the bridge to the offscreen download engine.

import {
  DEFAULT_SETTINGS, categoryFor, sanitizeFilename, filenameFromUrl, ensureExtension,
  fileTypePatterns, matchesFileTypes, hostMatches, extOf, parseContentDisposition, isActive,
  isLive, isRecording, canSaveRecording
} from './lib/util.js';
import { describeVariant } from './lib/hls.js';
import { currentWindow, nextChange, speedLimitAt, nextSpeedChange } from './lib/schedule.js';
import { byOrder, lineUp, moveInLine, findDuplicate, retryWait } from './lib/queue.js';
import { isNewer, latestVersion, RELEASE_PAGE } from './lib/update.js';
import { setLanguage, t, tx } from './lib/i18n.js';
import { ruleFor, cleanRules } from './lib/rules.js';
import { makeBackup, readBackup } from './lib/backup.js';
import { credentialsFor, listLogins, setLogin, removeLogin } from './lib/logins.js';
import { parseChecksum } from './lib/hash.js';

const EXT_ID = chrome.runtime.id;
const MANAGER_URL = chrome.runtime.getURL('manager.html');

let settings = { ...DEFAULT_SETTINGS };
let typePatterns = fileTypePatterns(settings.fileTypes);
const downloads = new Map();          // id -> record
const mediaByTab = new Map();         // tabId -> [media items]
const progressWindows = new Map();    // download id -> window id
const logByTab = new Map();           // tabId -> [detection log entries]
const sniffCount = new Map();         // tabId -> content checks done on this page
let bypassUntil = 0;
let relinkWait = null;                // { id, until }: the next matching download is a new link for this one

// Page scripts never need the extension's storage, so keep it out of their reach.
chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' }).catch(() => {});

// ---------------------------------------------------------------- state

const ready = (async () => {
  const data = await chrome.storage.local.get(['settings', 'downloads']);
  settings = { ...DEFAULT_SETTINGS, ...(data.settings || {}) };
  typePatterns = fileTypePatterns(settings.fileTypes);
  setLanguage(settings.language);
  for (const rec of Object.values(data.downloads || {})) downloads.set(rec.id, rec);
  const sess = await chrome.storage.session.get(null);
  for (const [tab, items] of Object.entries(sess.media || {})) mediaByTab.set(Number(tab), items);
  for (const [id, win] of Object.entries(sess.progressWindows || {})) progressWindows.set(id, win);
  bypassUntil = sess.bypassUntil || 0;
  relinkWait = sess.relinkWait || null;
  if (sess.tally) tally = sess.tally;
  for (const [key, val] of Object.entries(sess)) {
    if (!key.startsWith('log_')) continue;
    const tabId = Number(key.slice(4));
    logByTab.set(tabId, val.log || []);
    if (val.sniffs) sniffCount.set(tabId, val.sniffs);
  }
  await reconcile();
  schedulerTick();
  speedTick();
  retryTick();
  watchForUpdates();
})();

async function reconcile() {
  let alive = [];
  try {
    const ctx = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
    if (ctx.length) {
      const res = await chrome.runtime.sendMessage({ target: 'engine', cmd: 'status' });
      alive = (res && res.active) || [];
    }
  } catch { /* engine not running */ }

  for (const rec of downloads.values()) {
    if ((rec.status === 'connecting' || rec.status === 'downloading') && !alive.includes(rec.id)) {
      rec.status = 'paused';
      rec.speed = 0;
      // Direct-to-folder writes only reach the file when committed (on pause),
      // so after a crash fall back to the last committed state.
      if (rec.direct) restoreCheckpoint(rec);
      if (rec.scheduled) rec.status = 'queued'; // the scheduler picks it up again
    } else if (rec.status === 'saving') {
      let item = null;
      if (rec.chromeDownloadId) {
        [item] = await chrome.downloads.search({ id: rec.chromeDownloadId });
      }
      if (item && item.state === 'complete') markCompleted(rec, item);
      else if (!item || item.state !== 'in_progress') rec.status = 'paused';
    }
  }
  persist(true);
  schedule();
  watchHandoffs();
}

let persistTimer = null;
function persist(now = false) {
  const write = () => {
    persistTimer = null;
    const obj = {};
    for (const [id, rec] of downloads) obj[id] = rec;
    chrome.storage.local.set({ downloads: obj });
  };
  if (now) {
    clearTimeout(persistTimer);
    write();
  } else if (!persistTimer) {
    persistTimer = setTimeout(write, 1500);
  }
}

function broadcast(msg) {
  chrome.runtime.sendMessage(msg).catch(() => {});
}

function update(rec, now = false) {
  persist(now);
  broadcast({ type: 'update', rec });
}

function savePathFor(rec) {
  const name = sanitizeFilename(rec.filename);
  if (rec.folder) return `${rec.folder}/${name}`; // set by a rule for the website
  return settings.categoryFolders && rec.category && rec.category !== 'General'
    ? `${rec.category}/${name}` : name;
}

function freshStream(h) {
  const out = { total: 0, done: 0, written: 0 };
  for (const k of ['variantUrl', 'audioUrl', 'videoRep', 'audioRep', 'subChoice', 'live', 'from', 'limitMin', 'sound']) if (h && h[k] !== undefined) out[k] = h[k];
  return out;
}

function directInfo(rec) {
  return rec.direct ? { path: rec.savePath, diskName: rec.diskName } : null;
}

function restoreCheckpoint(rec) {
  const c = rec.checkpoint;
  if (c) {
    Object.assign(rec, { downloaded: c.downloaded || 0, segments: c.segments || [], hls: c.hls || rec.hls });
  } else {
    Object.assign(rec, { downloaded: 0, segments: [], hls: rec.hls ? freshStream(rec.hls) : null });
  }
}

function newId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

// ---------------------------------------------------------------- engine bridge

let creatingOffscreen = null;
async function ensureOffscreen() {
  const ctx = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
  if (ctx.length) return;
  if (!creatingOffscreen) {
    creatingOffscreen = chrome.offscreen.createDocument({
      url: 'offscreen.html',
      reasons: ['BLOBS', 'WORKERS'],
      justification: 'Runs the multi-connection download engine and assembles downloaded files.'
    }).finally(() => { creatingOffscreen = null; });
  }
  await creatingOffscreen;
}

async function engine(msg) {
  await ensureOffscreen();
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await chrome.runtime.sendMessage({ ...msg, target: 'engine' });
      if (res !== undefined) return res;
    } catch (e) {
      if (attempt === 2) throw e;
    }
    await new Promise(r => setTimeout(r, 150));
  }
  return undefined;
}

function engineOpts() {
  return {
    speedLimitKB: speedLimitAt(settings), subFormat: settings.subFormat, retries: settings.retries, checkpointMs: settings.checkpointMs || 60000, subtitles: settings.subtitles !== false, liveIdleMs: settings.liveIdleMs || 0,
    tsToMp4: settings.tsToMp4 !== false, hashFiles: !!settings.hashFiles,
    siteLimits: Object.fromEntries((settings.siteRules || []).filter(r => r.speedKB).map(r => [r.site, r.speedKB]))
  };
}

// ---------------------------------------------------------------- referer rules

async function setRefererRule(rec) {
  if (!rec.referrer || !/^https?:/.test(rec.referrer)) return;
  const condition = { initiatorDomains: [EXT_ID], tabIds: [chrome.tabs.TAB_ID_NONE] };
  if (rec.type === 'http') {
    try { condition.requestDomains = [new URL(rec.url).hostname]; } catch { /* ignore */ }
  }
  try {
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [rec.ruleId],
      addRules: [{
        id: rec.ruleId,
        priority: 1,
        action: {
          type: 'modifyHeaders',
          requestHeaders: [{ header: 'referer', operation: 'set', value: rec.referrer }]
        },
        condition
      }]
    });
  } catch (e) {
    console.warn('Referer rule failed', e);
  }
}

function clearRefererRule(rec) {
  chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [rec.ruleId] }).catch(() => {});
}

async function withReferer(req, fn) {
  const tmp = { ruleId: 1 + Math.floor(Math.random() * 2e9), ...req };
  await setRefererRule(tmp);
  try {
    return await fn();
  } finally {
    clearRefererRule(tmp);
  }
}

const probeWithReferer = (url, type, referrer) =>
  withReferer({ url, referrer, type: type === 'hls' || type === 'dash' ? type : 'http' }, () => engine({ cmd: 'probe', url, type }));

// ---------------------------------------------------------------- site logins
// Chrome does the sign-in itself (Basic, Digest), so a password only ever goes to the
// server it was saved for. Only SwiftGet's own requests are answered, never a page's.

const triedLogin = new Set(); // requests already answered once: a second question means "wrong"
chrome.webRequest.onAuthRequired.addListener((details, done) => {
  const mine = details.tabId < 0 && details.initiator === `chrome-extension://${EXT_ID}`;
  if (!mine || details.isProxy || triedLogin.has(details.requestId)) return done({});
  triedLogin.add(details.requestId);
  if (triedLogin.size > 500) triedLogin.clear();
  credentialsFor(details.url).then(c => done(c ? { authCredentials: c } : {}), () => done({}));
}, { urls: ['http://*/*', 'https://*/*'] }, ['asyncBlocking']);

// ---------------------------------------------------------------- scheduler / actions

function schedule() {
  // A live recording cannot wait and may run for hours, so it does not use up a slot.
  let active = [...downloads.values()].filter(r => (r.status === 'connecting' || r.status === 'downloading') && !isLive(r)).length;
  const waiting = [...downloads.values()].filter(r => r.status === 'waiting').sort(byOrder);
  for (const rec of waiting) {
    if (!isLive(rec) && active >= settings.maxActive) continue;
    startTask(rec);
    if (!isLive(rec)) active++;
  }
  updateAwake();
}

// ---------------------------------------------------------------- scheduler
// At the start time the queue ("Download later" items) starts; at the stop time
// whatever the scheduler started goes back to the queue with its progress kept.
// Downloads the user starts or stops by hand (rec.scheduled = false) are left alone.

let tickChain = Promise.resolve();
function schedulerTick() {
  tickChain = tickChain.then(runScheduler).catch(e => console.warn('Scheduler', e));
  return tickChain;
}

async function runScheduler() {
  const now = Date.now();
  const w = currentWindow(settings, now);
  const all = [...downloads.values()].sort(byOrder);
  if (!settings.schedule) {
    for (const rec of all) rec.scheduled = false;
    await chrome.storage.local.remove('schedStarted'); // switching it on again starts afresh
  } else if (w) {
    // Remember which window was started, so items queued later wait for the next one.
    const { schedStarted } = await chrome.storage.local.get('schedStarted');
    const fresh = schedStarted !== w.start;
    if (fresh) await chrome.storage.local.set({ schedStarted: w.start });
    for (const rec of all) {
      if (rec.status !== 'queued' || !(fresh || rec.scheduled)) continue;
      rec.scheduled = true;
      await resumeDownload(rec.id);
    }
  } else if (settings.schedStopOn) {
    for (const rec of all) {
      if (!rec.scheduled) continue;
      if (isRecording(rec)) { // the stop time ends a recording; there is nothing to continue later
        await finishRecording(rec.id);
        continue; // stays marked as scheduled so that no window pops up
      }
      if (rec.status !== 'completed' && (rec.status !== 'error' || rec.retryAt)) await toQueue(rec);
      rec.scheduled = false;
    }
  }
  const next = settings.schedule ? nextChange(settings, now) : null;
  if (next === null) await chrome.alarms.clear('scheduler');
  else await chrome.alarms.create('scheduler', { when: next });
  persist();
  updateAwake();
}

chrome.alarms.onAlarm.addListener(async a => {
  await ready;
  if (a.name === 'scheduler') schedulerTick();
  else if (a.name === 'speed') speedTick();
  else if (a.name === 'retry') retryTick();
  else if (a.name === 'update') lookForUpdate().catch(() => {});
});

// The speed limit can depend on the time of day: tell the engine when it changes.
async function speedTick() {
  const next = nextSpeedChange(settings);
  if (next === null) await chrome.alarms.clear('speed');
  else await chrome.alarms.create('speed', { when: next });
  await tellEngine();
  broadcast({ type: 'settings', settings });
}

async function tellEngine() {
  const ctx = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
  if (ctx.length) await engine({ cmd: 'settings', opts: engineOpts() }).catch(() => {});
}

// ---------------------------------------------------------------- automatic retry
// After a lost connection or a busy server the download stays in the list as failed,
// with the time of the next attempt (retryAt). Refusals such as "not found" do not
// come here, because waiting would not help.

function planRetry(rec) {
  if (!settings.retryLater || isLive(rec)) return false;
  const got = rec.downloaded || 0;
  if (got > (rec.retryFrom ?? -1)) rec.tries = 0; // it moved on since the last time
  const wait = retryWait(rec.tries || 0);
  if (wait === null) return false;
  rec.tries = (rec.tries || 0) + 1;
  rec.retryFrom = got;
  rec.retryAt = Date.now() + wait * (settings.retryUnitMs || 60000);
  return true;
}

function noRetry(rec) {
  delete rec.retryAt;
  delete rec.tries;
  delete rec.retryFrom;
}

async function retryTick(online = false) {
  const now = Date.now();
  for (const rec of [...downloads.values()].filter(r => r.retryAt && r.status === 'error').sort(byOrder)) {
    if (!online && rec.retryAt > now) continue;
    if (!navigator.onLine) { // does not count as an attempt
      rec.retryAt = now + 5 * 60000;
      update(rec, true);
      continue;
    }
    delete rec.retryAt;
    await resumeDownload(rec.id);
  }
  await armRetry();
}

async function armRetry() {
  const times = [...downloads.values()].filter(r => r.retryAt && r.status === 'error').map(r => r.retryAt);
  if (times.length) await chrome.alarms.create('retry', { when: Math.max(Date.now() + 100, Math.min(...times)) });
  else await chrome.alarms.clear('retry');
}

// ---------------------------------------------------------------- new versions

async function watchForUpdates() {
  if (!settings.checkUpdates) return void chrome.alarms.clear('update');
  if (!(await chrome.alarms.get('update'))) await chrome.alarms.create('update', { delayInMinutes: 5, periodInMinutes: 24 * 60 });
}

async function lookForUpdate() {
  const version = await latestVersion(settings.updateUrl);
  const { update: before } = await chrome.storage.local.get('update');
  await chrome.storage.local.set({ update: { version, checked: Date.now() } });
  const news = await updateInfo();
  broadcast({ type: 'newversion', ...news });
  if (news.available && settings.notify && !(before && before.version === version)) { // once per version
    chrome.notifications.create('new-version', {
      type: 'basic', iconUrl: 'icons/icon128.png',
      title: t('SwiftGet {version} is available', { version }), message: t('Click to open the download page.')
    });
  }
  return news;
}

async function updateInfo() {
  const { update: u } = await chrome.storage.local.get('update');
  const current = chrome.runtime.getManifest().version;
  return { current, version: u ? u.version : null, checked: u ? u.checked : null, available: !!u && isNewer(u.version, current), page: RELEASE_PAGE };
}

async function toQueue(rec) {
  if (isActive(rec) || rec.status === 'waiting') await pauseDownload(rec.id);
  if (!['paused', 'error'].includes(rec.status)) return;
  rec.status = 'queued';
  rec.error = null;
  noRetry(rec);
  update(rec, true);
}

function byHand(id) {
  const rec = downloads.get(id);
  if (!rec) return;
  rec.scheduled = false;
  delete rec.tries;
}

let awake = false;
function updateAwake() {
  const want = !!settings.schedAwake && [...downloads.values()].some(r => isRecording(r) || (r.scheduled && (isActive(r) || r.status === 'waiting' || r.retryAt)));
  if (want === awake) return;
  awake = want;
  if (want) chrome.power.requestKeepAwake('system');
  else chrome.power.releaseKeepAwake();
}

async function startTask(rec) {
  rec.status = 'connecting';
  rec.lastTry = Date.now();
  rec.error = null;
  rec.speed = 0;
  rec.checking = false;
  const rule = ruleFor(settings.siteRules, rec.url, rec.pageUrl);
  rec.site = rule ? rule.site : null; // for the speed limit of that website
  update(rec, true);
  await setRefererRule(rec);
  try {
    await engine({ cmd: 'start', rec, opts: engineOpts() });
  } catch (e) {
    failRecord(rec, 'Engine unavailable: ' + e.message);
  }
}

function createRecord(info) {
  const type = ['hls', 'dash', 'mp4'].includes(info.type) ? info.type : 'http'; // mp4: only the sound of an MP4 file
  let filename = info.filename ? String(info.filename) : filenameFromUrl(info.url);
  filename = sanitizeFilename(ensureExtension(filename, info.mime));
  const rule = ruleFor(settings.siteRules, info.url, info.pageUrl || info.referrer);
  const rec = {
    id: newId(),
    url: info.url,
    finalUrl: null,
    referrer: info.referrer || '',
    pageUrl: info.pageUrl || info.referrer || '',
    type,
    filename,
    nameLocked: !!info.nameLocked,
    category: info.category || categoryFor(filename),
    folder: rule ? rule.folder : '',
    savePath: '',
    size: info.size || null,
    mime: info.mime || '',
    downloaded: 0,
    resumable: null,
    segments: [],
    connections: Math.max(1, Math.min(32, Number(info.connections) || (rule && rule.connections) || settings.connections)),
    hls: type !== 'http' ? freshStream({
      variantUrl: info.variantUrl || null, audioUrl: info.audioUrl, videoRep: info.videoRep, audioRep: info.audioRep, subChoice: info.subChoice,
      sound: info.sound || undefined, live: info.live || undefined, from: info.from, limitMin: Number(info.limitMin) || undefined
    }) : null,
    direct: !!(settings.directSave && settings.directFolder),
    diskName: null,
    diskPath: null,
    checkpoint: null,
    status: 'queued',
    error: null,
    speed: 0,
    eta: null,
    createdAt: Date.now(),
    lastTry: null,
    completedAt: null,
    chromeDownloadId: null,
    ruleId: 1 + Math.floor(Math.random() * 2e9),
    description: info.description || '',
    expected: parseChecksum(info.checksum) ? String(info.checksum).trim() : '',
    mirrors: type === 'http' ? [...new Set(info.mirrors || [])].filter(u => /^https?:\/\//i.test(u) && u !== info.url).slice(0, 10) : [],
    captured: !!info.captured,
    handoff: false
  };
  rec.savePath = savePathFor(rec);
  return rec;
}

async function addDownload(info, startNow, quiet = false) {
  await ready;
  const rec = createRecord(info);
  downloads.set(rec.id, rec);
  if (startNow) {
    rec.status = 'waiting';
    if (settings.showProgress && !quiet) openProgress(rec.id);
  }
  if (!quiet) update(rec, true);
  else { persist(); broadcast({ type: 'update', rec }); }
  if (startNow && !quiet) schedule();
  return rec;
}

async function pauseDownload(id) {
  const rec = downloads.get(id);
  if (!rec) return;
  if (rec.status === 'error' && rec.retryAt) {
    noRetry(rec);
    rec.status = 'paused';
    update(rec, true);
    armRetry();
    return;
  }
  if (rec.status === 'waiting' || rec.status === 'queued') {
    rec.status = 'paused';
    update(rec, true);
    return;
  }
  if (inChrome(rec)) {
    await chrome.downloads.pause(rec.chromeDownloadId).catch(() => {});
    if (rec.status !== 'saving') return; // finished or failed meanwhile
    Object.assign(rec, { status: 'paused', speed: 0, eta: null });
    update(rec, true);
    return;
  }
  if (rec.status !== 'connecting' && rec.status !== 'downloading') return;
  rec.status = 'paused';
  rec.speed = 0;
  rec.eta = null;
  update(rec, true);
  try {
    const res = await engine({ cmd: 'pause', id });
    if (rec.status !== 'paused') return; // resumed meanwhile; the engine carries on from there
    if (res && res.state) {
      Object.assign(rec, res.state);
      if (rec.direct) rec.checkpoint = { downloaded: rec.downloaded, segments: rec.segments, hls: rec.hls };
    }
  } catch { /* ignore */ }
  clearRefererRule(rec);
  update(rec, true);
  schedule();
  if (!stillBusy()) tally = { done: 0, failed: 0 }; // stopped by hand: no "all finished"
}

// Ends a live recording and saves what was recorded. Also works on a paused or
// interrupted one, without contacting the server.
async function finishRecording(id) {
  const rec = downloads.get(id);
  if (!rec || !isLive(rec)) return;
  if (isRecording(rec)) {
    await engine({ cmd: 'finish', id });
  } else if (canSaveRecording(rec)) {
    rec.hls.finish = true;
    await startTask(rec);
  }
}

async function resumeDownload(id) {
  const rec = downloads.get(id);
  if (!rec || !['paused', 'error', 'queued'].includes(rec.status)) return;
  delete rec.retryAt;
  if (rec.handoff) return resumeInChrome(rec);
  rec.status = 'waiting';
  rec.error = null;
  update(rec, true);
  schedule();
}

async function removeDownloads(ids, deleteFile) {
  for (const id of ids) {
    const rec = downloads.get(id);
    if (!rec) continue;
    downloads.delete(id);
    if (rec.status !== 'completed') {
      engine({ cmd: 'cancel', id, direct: directInfo(rec) }).catch(() => {});
    } else if (rec.direct && deleteFile) {
      engine({ cmd: 'discard', id, direct: directInfo(rec) }).catch(() => {});
    }
    if (rec.chromeDownloadId) {
      if (deleteFile && rec.status === 'completed') {
        await chrome.downloads.removeFile(rec.chromeDownloadId).catch(() => {});
      }
      await dropChromeDownload(rec.chromeDownloadId, rec.status !== 'completed');
    }
    clearRefererRule(rec);
    broadcast({ type: 'removed', id });
  }
  persist(true);
  schedule();
}

async function redownload(id) {
  const rec = downloads.get(id);
  if (!rec) return;
  if (rec.handoff && rec.status !== 'completed' && rec.chromeDownloadId) {
    const old = rec.chromeDownloadId;
    rec.chromeDownloadId = null; // so its "interrupted" event is not taken for a failure
    await dropChromeDownload(old, true);
  } else if (isActive(rec)) await pauseDownload(id);
  await engine({ cmd: 'discard', id, direct: directInfo(rec) }).catch(() => {});
  Object.assign(rec, {
    diskName: null, diskPath: null, checkpoint: null, localPath: null, handoff: false, handoffPending: false,
    direct: !!(settings.directSave && settings.directFolder),
    downloaded: 0, segments: [], resumable: null, finalUrl: null, completedAt: null,
    chromeDownloadId: null, error: null, speed: 0, eta: null, status: 'waiting', check: undefined, checking: false, imported: undefined, source: undefined,
    hls: rec.type !== 'http' ? freshStream(rec.hls) : null
  });
  noRetry(rec);
  rec.savePath = savePathFor(rec);
  update(rec, true);
  schedule();
}

// ---------------------------------------------------------------- everything finished

let tally = { done: 0, failed: 0 };
const stillBusy = () => [...downloads.values()].some(r => isActive(r) || r.status === 'waiting' || (r.status === 'error' && r.retryAt));

function count(what) {
  tally[what]++;
  if (stillBusy()) return void chrome.storage.session.set({ tally });
  const { done, failed } = tally;
  tally = { done: 0, failed: 0 };
  chrome.storage.session.remove('tally');
  if (settings.notifyAll) {
    chrome.notifications.create('all-done', {
      type: 'basic', iconUrl: 'icons/icon128.png', silent: !!settings.soundAll,
      title: t('All downloads have finished'), message: failed ? t('{n} downloaded, {f} failed', { n: done, f: failed }) : t('{n} downloaded', { n: done })
    });
  }
  if (settings.soundAll) engine({ cmd: 'chime' }).catch(() => {});
  broadcast({ type: 'alldone', done, failed });
}

function failRecord(rec, error, temporary = false) {
  rec.status = 'error';
  rec.error = error;
  rec.speed = 0;
  rec.eta = null;
  if (rec.hls) delete rec.hls.finish;
  clearRefererRule(rec);
  const again = temporary && planRetry(rec);
  if (again) armRetry();
  else noRetry(rec);
  update(rec, true);
  schedule();
  if (!again) count('failed');
}

function markCompleted(rec, item) {
  noRetry(rec);
  rec.status = 'completed';
  rec.completedAt = Date.now();
  rec.speed = 0;
  rec.eta = null;
  if (item) {
    rec.localPath = item.filename;
    if (item.fileSize > 0) rec.size = item.fileSize;
    rec.downloaded = rec.size || rec.downloaded;
  }
}

// ---------------------------------------------------------------- engine events

async function onEngineEvent(msg) {
  await ready;
  if (msg.type === 'online') return void setTimeout(() => retryTick(true), 3000); // give the network a moment
  const rec = downloads.get(msg.id);
  if (!rec) return;

  if (msg.type === 'progress') {
    const p = msg.patch || {};
    if (p.serverFilename && !rec.nameLocked) {
      rec.filename = sanitizeFilename(ensureExtension(p.serverFilename, p.mime || rec.mime));
      rec.category = categoryFor(rec.filename);
      rec.savePath = savePathFor(rec);
      rec.nameLocked = true;
    }
    delete p.serverFilename;
    if (p.fixExt) {
      const cur = extOf(rec.filename);
      if (cur !== p.fixExt && ['', 'ts', 'mp4', 'm4a', 'webm', 'm3u8', 'mpd'].includes(cur)) {
        rec.filename = (cur ? rec.filename.slice(0, -(cur.length + 1)) : rec.filename) + '.' + p.fixExt;
        rec.savePath = savePathFor(rec);
      }
      delete p.fixExt;
    }
    Object.assign(rec, p);
    update(rec);
  } else if (msg.type === 'subtitle') {
    await saveSubtitle(rec, msg);
  } else if (msg.type === 'started') {
    if (rec.status === 'connecting') {
      rec.status = 'downloading';
      update(rec, true);
      if (isLive(rec)) schedule(); // it does not count towards the limit
    }
  } else if (msg.type === 'failed') {
    if (rec.status === 'paused') return;
    if (msg.rejected && rec.type === 'http' && rec.captured && !rec.handoff) {
      if (await handToChrome(rec, msg.error)) return;
    }
    failRecord(rec, msg.error || 'Download failed', !!msg.temporary);
    if (settings.notify && !rec.retryAt) {
      chrome.notifications.create('err-' + rec.id, {
        type: 'basic', iconUrl: 'icons/icon128.png',
        title: t('Download failed'), message: `${rec.filename}\n${tx(rec.error)}`
      });
    }
  } else if (msg.type === 'complete') {
    if (rec.status === 'paused') return;
    if (msg.direct) {
      clearRefererRule(rec);
      markCompleted(rec, null);
      rec.size = rec.downloaded = msg.size;
      rec.localPath = rec.diskPath;
      rec.checkpoint = null;
      update(rec, true);
      onCompleted(rec);
      schedule();
      return;
    }
    rec.status = 'saving';
    rec.speed = 0;
    rec.eta = null;
    rec.blobUrl = msg.blobUrl;
    if (msg.size) rec.size = rec.downloaded = msg.size;
    clearRefererRule(rec);
    update(rec, true);
    try {
      const dlId = await chrome.downloads.download({
        url: msg.blobUrl, filename: rec.savePath, conflictAction: 'uniquify', saveAs: false
      });
      rec.chromeDownloadId = dlId;
      update(rec, true);
    } catch (e) {
      failRecord(rec, 'Could not save file: ' + e.message);
    }
    schedule();
  }
}

chrome.downloads.onChanged.addListener(async delta => {
  if (!delta.state && !delta.paused) return;
  await ready;
  const rec = [...downloads.values()].find(r => r.chromeDownloadId === delta.id);
  if (!rec) return;
  if (!delta.state) {
    // Paused or resumed from Chrome's own download list: keep our status in step.
    if (!rec.handoff) return;
    if (delta.paused.current && rec.status === 'saving') Object.assign(rec, { status: 'paused', speed: 0, eta: null });
    else if (!delta.paused.current && rec.status === 'paused') rec.status = 'saving';
    else return;
    update(rec, true);
    watchHandoffs();
    return;
  }
  if (delta.state.current === 'complete') {
    const [item] = await chrome.downloads.search({ id: delta.id });
    markCompleted(rec, item);
    engine({ cmd: 'cleanup', id: rec.id, blobUrl: rec.blobUrl }).catch(() => {});
    delete rec.blobUrl;
    update(rec, true);
    onCompleted(rec);
  } else if (delta.state.current === 'interrupted') {
    if (rec.handoff) {
      const [item] = await chrome.downloads.search({ id: delta.id });
      // Keep the id when Chrome can continue the partial file; Resume uses it.
      if (!item || !item.canResume) rec.chromeDownloadId = null;
      failRecord(rec, item && item.error === 'USER_CANCELED' ? "Cancelled in Chrome's download list"
        : `Chrome's own download also failed (${(item && item.error) || 'interrupted'})`,
      !!item && item.canResume && /^NETWORK_/.test(item.error || ''));
      return;
    }
    failRecord(rec, 'Saving to disk was interrupted. Resume to try again.');
    rec.chromeDownloadId = null;
  }
});

// ---------------------------------------------------------------- subtitles

const sideFiles = new Map(); // data: URL -> path, for subtitle files we save

async function saveSubtitle(rec, msg) {
  const stem = rec.filename.replace(/\.[a-z0-9]{1,5}$/i, '');
  const tag = sanitizeFilename(msg.lang || msg.name || 'subtitles').replace(/\s+/g, '_');
  const name = sanitizeFilename(`${stem}.${tag}${msg.forced ? '.forced' : ''}.${msg.ext}`);
  const dir = rec.savePath.includes('/') ? rec.savePath.slice(0, rec.savePath.lastIndexOf('/') + 1) : '';
  try {
    let saved;
    if (rec.direct) {
      const r = await engine({ cmd: 'saveText', direct: { path: dir + name }, text: msg.text });
      saved = r && r.diskPath;
    } else {
      const bytes = new TextEncoder().encode(msg.text);
      let bin = '';
      for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      const url = `data:${msg.ext === 'srt' ? 'application/x-subrip' : 'text/vtt'};charset=utf-8;base64,${btoa(bin)}`;
      sideFiles.set(url, dir + name);
      await chrome.downloads.download({ url, filename: dir + name, conflictAction: 'uniquify', saveAs: false });
      saved = dir + name;
    }
    rec.subtitles = (rec.subtitles || []).concat(saved || name);
    update(rec, true);
  } catch (e) {
    console.warn('Could not save subtitles', e);
  }
}

// ---------------------------------------------------------------- hand-off to Chrome
// When the server refuses SwiftGet's own request for a captured download
// (expired token, login check, one-time link), let Chrome's downloader try it.

async function handToChrome(rec, reason) {
  try {
    await engine({ cmd: 'discard', id: rec.id, direct: directInfo(rec) }).catch(() => {});
    clearRefererRule(rec);
    Object.assign(rec, {
      handoff: true, handoffPending: true, handoffReason: reason,
      status: 'saving', error: null, speed: 0, eta: null,
      downloaded: 0, segments: [], resumable: false, direct: false, diskName: null, diskPath: null
    });
    update(rec, true);
    const dlId = await chrome.downloads.download({ url: rec.url, conflictAction: 'uniquify', saveAs: false });
    if (downloads.get(rec.id) !== rec) { // removed while Chrome was starting it
      await dropChromeDownload(dlId, true);
      return true;
    }
    rec.chromeDownloadId = dlId;
    update(rec, true);
    watchHandoffs();
    schedule();
    return true;
  } catch (e) {
    rec.handoff = rec.handoffPending = false;
    failRecord(rec, `${reason} (Chrome could not take it over either: ${e.message})`);
    return true;
  }
}

const inChrome = rec => !!rec.handoff && rec.status === 'saving' && !!rec.chromeDownloadId;

// Erasing only forgets a download; a running one has to be cancelled first.
async function dropChromeDownload(dlId, cancel) {
  if (cancel) await chrome.downloads.cancel(dlId).catch(() => {});
  await chrome.downloads.erase({ id: dlId }).catch(() => {});
}

async function resumeInChrome(rec) {
  const dlId = rec.chromeDownloadId;
  const [item] = dlId ? await chrome.downloads.search({ id: dlId }).catch(() => []) : [];
  if (item && item.state === 'complete') {
    markCompleted(rec, item);
    update(rec, true);
    return;
  }
  if (item && (item.state === 'in_progress' || item.canResume)) {
    Object.assign(rec, { status: 'saving', error: null });
    update(rec, true);
    try {
      if (item.paused || item.state === 'interrupted') await chrome.downloads.resume(dlId);
      watchHandoffs();
      return;
    } catch { /* cannot continue: start over below */ }
  }
  rec.chromeDownloadId = null;
  if (dlId) await dropChromeDownload(dlId, true);
  await handToChrome(rec, rec.handoffReason || 'The server refused the request');
}

let handoffTimer = null;
function watchHandoffs() {
  if (handoffTimer) return;
  handoffTimer = setInterval(async () => {
    const list = [...downloads.values()].filter(r => r.handoff && r.status === 'saving' && r.chromeDownloadId);
    if (!list.length) { clearInterval(handoffTimer); handoffTimer = null; return; }
    for (const rec of list) {
      const [item] = await chrome.downloads.search({ id: rec.chromeDownloadId }).catch(() => []);
      if (!item || item.state !== 'in_progress' || rec.status !== 'saving') continue;
      const prev = rec.downloaded || 0;
      rec.downloaded = item.bytesReceived;
      if (item.totalBytes > 0) rec.size = item.totalBytes;
      rec.speed = Math.max(0, rec.downloaded - prev);
      rec.eta = rec.size && rec.speed ? (rec.size - rec.downloaded) / rec.speed : null;
      broadcast({ type: 'update', rec });
    }
  }, 1000);
}

// Recent form submissions (POST navigations), so their downloads stay with Chrome.
const recentPosts = new Map();
chrome.webRequest.onBeforeRequest.addListener(d => {
  if (d.method !== 'POST') return;
  recentPosts.set(d.url, Date.now());
  if (recentPosts.size > 200) recentPosts.delete(recentPosts.keys().next().value);
}, { urls: ['http://*/*', 'https://*/*'], types: ['main_frame', 'sub_frame'] });

function wasPosted(url) {
  const t = recentPosts.get(url);
  return !!t && Date.now() - t < 5 * 60 * 1000;
}

function onCompleted(rec) {
  updateAwake();
  count('done');
  if (settings.notify && !settings.notifyAll) {
    chrome.notifications.create('done-' + rec.id, {
      type: 'basic', iconUrl: 'icons/icon128.png',
      title: rec.check && rec.check.ok === false ? t('The file differs from its checksum') : isLive(rec) ? t('Recording saved') : t('Download complete'), message: rec.filename
    });
  }
  // No pop-ups for scheduled downloads: nobody may be there to close them.
  if ((settings.showComplete && !rec.scheduled) || progressWindows.has(rec.id)) openProgress(rec.id);
}

chrome.notifications.onClicked.addListener(async nid => {
  await ready;
  if (nid === 'new-version') {
    chrome.tabs.create({ url: RELEASE_PAGE });
    chrome.notifications.clear(nid);
    return;
  }
  const id = nid.replace(/^(done|err)-/, '');
  const rec = downloads.get(id);
  if (rec && rec.status === 'completed' && rec.chromeDownloadId) chrome.downloads.show(rec.chromeDownloadId);
  else openManager();
  chrome.notifications.clear(nid);
});

// ---------------------------------------------------------------- capture

chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
  handleDetermining(item, suggest);
  return true;
});

async function handleDetermining(item, suggest) {
  await ready;
  try {
    if (item.byExtensionId === EXT_ID) {
      const rec = [...downloads.values()].find(r => r.blobUrl && r.blobUrl === item.url);
      const handed = !rec && [...downloads.values()].find(r => r.handoffPending && r.url === item.url);
      if (handed) {
        handed.handoffPending = false;
        if (!handed.nameLocked) {
          const name = (item.filename || '').split(/[\\/]/).pop();
          if (name) {
            handed.filename = sanitizeFilename(name);
            handed.category = categoryFor(handed.filename);
          }
        }
        handed.savePath = savePathFor(handed);
        suggest({ filename: handed.savePath, conflictAction: 'uniquify' });
        update(handed, true);
      } else if (rec) {
        suggest({ filename: rec.savePath, conflictAction: 'uniquify' });
      } else if (sideFiles.has(item.url)) {
        // Chrome drops downloads.download's filename once this listener exists, so repeat it.
        suggest({ filename: sideFiles.get(item.url), conflictAction: 'uniquify' });
        sideFiles.delete(item.url);
      } else {
        suggest();
      }
      return;
    }
    if (await takeNewLink(item, suggest)) return;
    if (shouldCapture(item)) {
      suggest();
      await chrome.downloads.cancel(item.id).catch(() => {});
      chrome.downloads.erase({ id: item.id }).catch(() => {});
      const name = (item.filename || '').split(/[\\/]/).pop();
      const info = {
        url: item.finalUrl || item.url,
        filename: name || undefined,
        nameLocked: !!name,
        size: item.totalBytes > 0 ? item.totalBytes : (item.fileSize > 0 ? item.fileSize : null),
        mime: item.mime,
        referrer: item.referrer,
        captured: true
      };
      if (settings.showDialog || (settings.warnDuplicates && findDuplicate(downloads.values(), info))) openDialog(info);
      else addDownload(info, true);
      return;
    }
    suggest();
  } catch (e) {
    console.warn('Capture error', e);
    try { suggest(); } catch { /* already suggested */ }
  }
}

// ---------------------------------------------------------------- new link for a stopped download

// Continues a download from another address. When that is not the same file, returns
// { differs } unless restart is set, which downloads the new one from the beginning.
async function relink(id, url, { restart = false, referrer } = {}) {
  const rec = downloads.get(id);
  if (!rec || rec.status === 'completed') throw new Error('This download has already finished');
  if (!/^https?:\/\//i.test(url || '')) throw new Error('Enter a valid http(s) URL.');
  if (isRecording(rec)) throw new Error('Stop the recording first');
  if (isActive(rec) || rec.status === 'waiting') await pauseDownload(id);
  if (relinkWait && relinkWait.id === id) waitForLink(null);
  const started = rec.type === 'http' && !rec.handoff && rec.resumable && rec.downloaded > 0;
  if (started && !restart) {
    const res = await withReferer({ url, referrer: referrer || rec.referrer, type: 'http' }, () => engine({
      cmd: 'sameFile', id, url, size: rec.size, segments: rec.segments, direct: directInfo(rec)
    }));
    if (!res || res.error) throw new Error((res && res.error) || 'Could not check the file.');
    if (!res.same) return { differs: true, why: res.why };
  }
  rec.url = url;
  rec.finalUrl = null;
  if (referrer) rec.referrer = referrer;
  byHand(id);
  if (restart) rec.mirrors = []; // they have the old file
  if (restart || rec.handoff) await redownload(id);
  else await resumeDownload(id);
  return { ok: true };
}

function waitForLink(id) {
  relinkWait = id ? { id, until: Date.now() + 10 * 60 * 1000 } : null;
  chrome.storage.session.set({ relinkWait });
}

// "Get it from the page": the next download that can be this file gives its link.
async function takeNewLink(item, suggest) {
  if (!relinkWait) return false;
  const rec = downloads.get(relinkWait.id);
  if (!rec || rec.status === 'completed' || Date.now() > relinkWait.until) { waitForLink(null); return false; }
  const url = item.finalUrl || item.url;
  if (item.incognito || Date.now() < bypassUntil || !/^https?:/i.test(url) || wasPosted(item.url) || wasPosted(url)) return false;
  if (item.totalBytes > 0 && rec.size && item.totalBytes !== rec.size) return false; // another file
  suggest();
  await chrome.downloads.cancel(item.id).catch(() => {});
  chrome.downloads.erase({ id: item.id }).catch(() => {});
  const res = await relink(rec.id, url, { referrer: item.referrer }).catch(e => ({ error: e.message }));
  if (res.ok) openProgress(rec.id);
  else openDialog({ url, referrer: item.referrer, size: item.totalBytes > 0 ? item.totalBytes : null, mime: item.mime });
  return true;
}

function shouldCapture(item) {
  if (!settings.capture) return false;
  if (item.incognito) return false;
  if (Date.now() < bypassUntil) {
    bypassUntil = 0;
    chrome.storage.session.set({ bypassUntil: 0 });
    return false;
  }
  const url = item.finalUrl || item.url;
  if (!/^https?:/i.test(url)) return false;
  // A form submission can't be repeated safely: leave it to Chrome.
  if (wasPosted(item.url) || wasPosted(url)) return false;
  if (hostMatches(url, settings.excludedSites) || (item.referrer && hostMatches(item.referrer, settings.excludedSites))) {
    return false;
  }
  const name = (item.filename || '').split(/[\\/]/).pop() || filenameFromUrl(url);
  if (!matchesFileTypes(ensureExtension(name, item.mime), typePatterns)) return false;
  const size = item.totalBytes > 0 ? item.totalBytes : 0;
  if (size && size < settings.minSizeKB * 1024) return false;
  return true;
}

// ---------------------------------------------------------------- windows

async function openPopupWindow(url, width, height) {
  let left, top;
  try {
    const w = await chrome.windows.getLastFocused();
    if (w && w.width) {
      left = Math.max(0, Math.round(w.left + (w.width - width) / 2));
      top = Math.max(0, Math.round(w.top + (w.height - height) / 2));
    }
  } catch { /* no window */ }
  return chrome.windows.create({ url, type: 'popup', width, height, left, top, focused: true });
}

async function openDialog(info) {
  const token = newId();
  await chrome.storage.session.set({ ['dlg_' + token]: info });
  openPopupWindow(`dialog.html?t=${token}`, 600, 620);
}

async function openProgress(id) {
  const existing = progressWindows.get(id);
  if (existing) {
    try {
      await chrome.windows.update(existing, { focused: true });
      return;
    } catch {
      progressWindows.delete(id);
    }
  }
  const win = await openPopupWindow(`progress.html?id=${encodeURIComponent(id)}`, 560, 480);
  if (win) {
    progressWindows.set(id, win.id);
    chrome.storage.session.set({ progressWindows: Object.fromEntries(progressWindows) });
  }
}

chrome.windows.onRemoved.addListener(winId => {
  for (const [id, w] of progressWindows) {
    if (w === winId) progressWindows.delete(id);
  }
  chrome.storage.session.set({ progressWindows: Object.fromEntries(progressWindows) });
});

async function openManager() {
  const tabs = await chrome.tabs.query({ url: MANAGER_URL + '*' });
  if (tabs.length) {
    chrome.windows.update(tabs[0].windowId, { focused: true });
    chrome.tabs.update(tabs[0].id, { active: true });
    return;
  }
  openPopupWindow('manager.html', 1100, 680);
}

chrome.commands.onCommand.addListener(cmd => {
  if (cmd === 'open-manager') openManager();
});

// ---------------------------------------------------------------- video grabber

const MEDIA_EXT = ['mp4', 'webm', 'mkv', 'flv', 'mov', 'm4v', 'avi', 'wmv', '3gp', 'mp3', 'm4a', 'aac', 'ogg', 'oga', 'opus', 'wav', 'flac'];
const SKIP_HOSTS = ['googlevideo.com', 'youtube.com', 'ytimg.com'];

function header(headers, name) {
  const h = (headers || []).find(x => x.name.toLowerCase() === name);
  return h ? h.value : '';
}

// Requests whose type says "maybe a playlist": we read their first bytes.
const SNIFF_TYPES = ['', 'text/plain', 'application/octet-stream', 'binary/octet-stream', 'application/x-www-form-urlencoded', 'text/html', 'application/xml', 'text/xml', 'application/binary', 'application/force-download'];
const STATIC_EXT = ['js', 'mjs', 'css', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'svg', 'ico', 'woff', 'woff2', 'ttf', 'otf', 'eot', 'json', 'map', 'wasm', 'vtt', 'srt', 'key', 'php', 'html', 'htm'];

const sniffed = new Set();      // urls (without query) already sniffed

function logDetection(tabId, entry) {
  const list = logByTab.get(tabId) || [];
  list.push({ time: Date.now(), ...entry, url: String(entry.url).slice(0, 600) });
  if (list.length > 150) list.splice(0, list.length - 150);
  logByTab.set(tabId, list);
  saveLog(tabId);
  broadcast({ type: 'detectlog', tabId });
}

// Chrome stops the service worker when idle, so the log also lives in session
// storage (cleared when the browser closes).
const logTimers = new Map();
function saveLog(tabId) {
  if (logTimers.has(tabId)) return;
  logTimers.set(tabId, setTimeout(() => {
    logTimers.delete(tabId);
    if (!logByTab.has(tabId)) return;
    chrome.storage.session.set({ ['log_' + tabId]: { log: logByTab.get(tabId), sniffs: sniffCount.get(tabId) || 0 } })
      .catch(e => console.warn('Could not keep the detection log', e.message));
  }, 300));
}

chrome.webRequest.onHeadersReceived.addListener(details => {
  if (details.tabId < 0) return;
  onMediaResponse(details);
}, { urls: ['http://*/*', 'https://*/*'], types: ['media', 'xmlhttprequest', 'other', 'object'] }, ['responseHeaders']);

function urlKey(url) {
  try { const u = new URL(url); return u.origin + u.pathname; } catch { return url; }
}

async function onMediaResponse(details) {
  await ready;
  const url = details.url;
  let host;
  try { host = new URL(url).hostname; } catch { return; }
  const ct = header(details.responseHeaders, 'content-type').toLowerCase().split(';')[0].trim();
  const ext = extOf(url);
  const len = Number(header(details.responseHeaders, 'content-length')) || null;
  const entry = { url, ct: ct || '(none)', status: details.statusCode, reqType: details.type };
  const log = decision => logDetection(details.tabId, { ...entry, decision });

  // Classify by content type / extension first.
  let kind = null;
  if (ct.includes('mpegurl') || ext === 'm3u8' || ext === 'm3u') kind = 'hls';
  else if (ct.includes('dash+xml') || ext === 'mpd') kind = 'dash';
  else if (ct === 'video/mp2t' || ct === 'video/iso.segment' || ext === 'ts' || ext === 'm4s' || ext === 'cmfv' || ext === 'cmfa') {
    return; // stream segments: too noisy to log
  } else if (ct.startsWith('video/') || ct.startsWith('audio/') || (MEDIA_EXT.includes(ext) && (ct === '' || ct.includes('octet-stream')))) kind = 'file';

  const mediaish = !!kind;
  const sniffable = !kind && details.type !== 'media' && SNIFF_TYPES.includes(ct) && !STATIC_EXT.includes(ext) &&
    !(len && len > (settings.sniffMaxKB ?? 2048) * 1024) && (settings.sniffPerPage ?? 40) > 0;
  if (!mediaish && !sniffable) return; // ordinary page traffic, not worth logging

  if (!settings.grabber) return log('skipped: video grabber is turned off');
  if (SKIP_HOSTS.some(h => host === h || host.endsWith('.' + h))) return log('skipped: YouTube is not supported');
  if (details.statusCode !== 200 && details.statusCode !== 206) return log(`skipped: HTTP ${details.statusCode}`);

  const items = mediaByTab.get(details.tabId) || [];
  if (items.some(i => i.url === url)) return; // duplicate, already listed

  const ref = await refererFor(details);
  if (details.frameId > 0) entry.frame = ref;

  if (!kind) {
    const key = urlKey(url);
    if (sniffed.has(key)) return;
    const n = sniffCount.get(details.tabId) || 0;
    if (n >= (settings.sniffPerPage ?? 40)) return log('skipped: content check limit reached for this page (see Options)');
    sniffCount.set(details.tabId, n + 1);
    sniffed.add(key);
    if (sniffed.size > 5000) sniffed.clear();
    const res = await sniffWithReferer(url, ref);
    if (!res || !res.kind) return log(`checked content: not a playlist${res && res.why && res.why !== 'content is not a playlist' ? ` (${res.why})` : ''}`);
    kind = res.kind;
    entry.sniffed = true;
  }

  let size = null;
  const range = header(details.responseHeaders, 'content-range');
  const m = /\/(\d+)\s*$/.exec(range);
  if (m) size = Number(m[1]);
  else if (details.statusCode === 200) size = len;
  if (kind === 'file' && size !== null && size < settings.grabberMinKB * 1024) {
    return log(`skipped: too small (${Math.round(size / 1024)} KB < ${settings.grabberMinKB} KB, see Options)`);
  }

  const item = {
    key: newId(),
    url,
    kind,
    mime: ct,
    size,
    name: parseContentDisposition(header(details.responseHeaders, 'content-disposition')) || filenameFromUrl(url),
    pageUrl: '',
    frameUrl: details.frameId > 0 ? ref : '',
    referrer: ref,
    hidden: false,
    label: '',
    found: Date.now()
  };
  try {
    const tab = await chrome.tabs.get(details.tabId);
    item.title = tab.title || '';
    item.pageUrl = tab.url || details.initiator || '';
    if (!item.referrer) item.referrer = item.pageUrl;
  } catch { return; }

  const list = mediaByTab.get(details.tabId) || [];
  if (list.some(i => i.url === url)) return;
  list.push(item);
  if (list.length > 60) list.shift();
  mediaByTab.set(details.tabId, list);

  if (kind === 'hls') await annotateHls(details.tabId, item);
  else if (kind === 'dash') await annotateDash(details.tabId, item);
  else item.label = labelForFile(item);
  log(`added: ${item.label || kind}${entry.sniffed ? ' (recognised by content)' : ''}${item.frameUrl ? ' · from embedded player frame' : ''}`);
  mediaChanged(details.tabId);
}

// The page (or embedded player frame) that made the request is the right Referer.
// Chrome only reports the requester's origin, so look the frame's full URL up.
async function refererFor(details) {
  try {
    if (details.frameId > 0) {
      const f = await chrome.webNavigation.getFrame({ tabId: details.tabId, frameId: details.frameId });
      if (f && /^https?:/.test(f.url)) return f.url;
    } else if (details.frameId === 0) {
      const t = await chrome.tabs.get(details.tabId);
      if (t && /^https?:/.test(t.url)) return t.url;
    }
  } catch {}
  const ini = details.initiator || '';
  return /^https?:/.test(ini) ? ini + '/' : '';
}

async function sniffWithReferer(url, referrer) {
  const tmp = { ruleId: 1 + Math.floor(Math.random() * 2e9), url, referrer, type: 'http' };
  await setRefererRule(tmp);
  try {
    return await engine({ cmd: 'sniff', url });
  } catch {
    return null;
  } finally {
    clearRefererRule(tmp);
  }
}

function labelForFile(item) {
  const ext = extOf(item.name) || (item.mime.split('/')[1] || '').toUpperCase();
  return `${(ext || 'media').toUpperCase()}`;
}

async function annotateHls(tabId, item) {
  try {
    const info = await probeWithReferer(item.url, 'hls', item.referrer || item.pageUrl);
    if (!info || info.error) {
      item.label = 'HLS stream';
      return;
    }
    const items = mediaByTab.get(tabId) || [];
    if (info.master) {
      item.variants = info.variants;
      item.label = `HLS · ${info.variants.length} qualit${info.variants.length === 1 ? 'y' : 'ies'}`;
      if (info.variants[0]) item.label += ` (best ${describeVariant(info.variants[0])})`;
      item.audio = info.audio || [];
      item.subtitles = info.subtitles || [];
      const children = new Set(info.variants.map(v => v.url).concat(item.audio.map(a => a.url), item.subtitles.map(t => t.url)));
      for (const other of items) if (children.has(other.url)) other.hidden = true;
    } else {
      item.duration = info.duration;
      item.label = info.live ? 'HLS · live' : `HLS · ${formatDur(info.duration)}`;
      if (items.some(o => o.variants && (o.variants.some(v => v.url === item.url) || (o.audio || []).some(a => a.url === item.url) || (o.subtitles || []).some(t => t.url === item.url)))) item.hidden = true;
    }
  } catch {
    item.label = 'HLS stream';
  }
}

async function annotateDash(tabId, item) {
  try {
    const info = await probeWithReferer(item.url, 'dash', item.referrer || item.pageUrl);
    if (!info || info.error) { item.label = 'DASH stream'; return; }
    item.videos = info.videos;
    item.audios = info.audios;
    item.subtitles = info.subtitles || [];
    item.drm = info.drm;
    item.live = info.live;
    item.window = info.window;
    const best = info.videos[0];
    item.label = `DASH · ${info.live ? 'live' : formatDur(info.duration)}${best ? ' · up to ' + best.label.split(' · ')[0] : ''}${info.audios.length ? ' + audio' : ''}${info.drm ? ' · DRM (not downloadable)' : ''}`;
  } catch {
    item.label = 'DASH stream';
  }
}

function formatDur(s) {
  if (!s) return '';
  s = Math.round(s);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  return (h ? `${h}:${String(m).padStart(2, '0')}` : `${m}`) + `:${String(sec).padStart(2, '0')}`;
}

// The button over players runs inside web pages, which cannot load the translations.
const buttonLabels = () => ({ download: t('Download video'), title: t('Download this video with SwiftGet'), hide: t('Hide') });

let mediaPersistTimer = null;
function mediaChanged(tabId) {
  const visible = visibleMedia(tabId);
  chrome.action.setBadgeBackgroundColor({ tabId, color: '#1a73e8' }).catch(() => {});
  chrome.action.setBadgeText({ tabId, text: visible.length ? String(visible.length) : '' }).catch(() => {});
  if (settings.grabberButton) {
    chrome.tabs.sendMessage(tabId, { type: 'media', items: visible, labels: buttonLabels() }).catch(() => {});
  }
  broadcast({ type: 'media', tabId });
  clearTimeout(mediaPersistTimer);
  mediaPersistTimer = setTimeout(() => {
    chrome.storage.session.set({ media: Object.fromEntries(mediaByTab) });
  }, 500);
}

function dirOf(url) {
  try { const u = new URL(url); return u.origin + u.pathname.slice(0, u.pathname.lastIndexOf('/') + 1); } catch { return url; }
}

function visibleMedia(tabId) {
  const items = mediaByTab.get(tabId) || [];
  // Media files sitting next to a manifest are usually that stream's segments.
  const streamDirs = items.filter(i => i.kind !== 'file').map(i => dirOf(i.url));
  return items.filter(i => !i.hidden && !(i.kind === 'file' && streamDirs.some(d => i.url.startsWith(d))));
}

chrome.tabs.onUpdated.addListener(async (tabId, info) => {
  if (info.status === 'loading' && info.url) {
    await ready;
    sniffCount.delete(tabId);
    logDetection(tabId, { url: info.url, ct: '', status: '', reqType: 'navigation', decision: 'page loaded: list cleared' });
    if (mediaByTab.has(tabId)) {
      mediaByTab.delete(tabId);
      mediaChanged(tabId);
    }
  }
});

chrome.tabs.onRemoved.addListener(async tabId => {
  await ready;
  logByTab.delete(tabId);
  sniffCount.delete(tabId);
  chrome.storage.session.remove('log_' + tabId);
  if (mediaByTab.delete(tabId)) chrome.storage.session.set({ media: Object.fromEntries(mediaByTab) });
});

function mediaToInfo(item) {
  // Untitled pages report their URL as the title; fall back to the page's file name then.
  const titled = item.title && !(item.pageUrl || '').includes(item.title.replace(/^https?:\/\//, ''));
  const base = sanitizeFilename(titled ? item.title : (filenameFromUrl(item.pageUrl).replace(/\.[a-z0-9]{1,5}$/i, '') || 'video'));
  if (item.kind === 'hls') {
    return {
      url: item.url, type: 'hls', filename: base + '.ts', referrer: item.referrer || item.pageUrl, pageUrl: item.pageUrl,
      variants: item.variants || null, audio: item.audio || null, subtitles: item.subtitles || null, mediaTitle: item.title
    };
  }
  if (item.kind === 'dash') {
    return {
      url: item.url, type: 'dash', filename: base + '.mp4', referrer: item.referrer || item.pageUrl, pageUrl: item.pageUrl,
      videos: item.videos || null, audios: item.audios || null, subtitles: item.subtitles || null, drm: !!item.drm, live: !!item.live, window: item.window || 0, mediaTitle: item.title
    };
  }
  let name = item.name;
  const generic = !extOf(name) || /^(videoplayback|video|media|play|stream|index|master|file|download)\./i.test(name);
  if (generic) name = ensureExtension(base, item.mime) || base;
  return {
    url: item.url, type: 'http', filename: name, nameLocked: true, size: item.size,
    mime: item.mime, referrer: item.referrer || item.pageUrl, pageUrl: item.pageUrl
  };
}

// ---------------------------------------------------------------- context menus

const MENUS = [
  ['sg-link', 'Download with SwiftGet', ['link']],
  ['sg-media', 'Download this media with SwiftGet', ['video', 'audio', 'image']],
  ['sg-all', 'Download all links with SwiftGet', ['page', 'selection']],
  ['sg-manager', 'Open SwiftGet manager', ['action']]
];

chrome.runtime.onInstalled.addListener(async details => {
  await ready;
  chrome.contextMenus.removeAll(() => {
    for (const [id, title, contexts] of MENUS) chrome.contextMenus.create({ id, title: t(title), contexts });
  });
  if (details.reason === 'install') {
    // Inject the content script into tabs that were already open.
    const tabs = await chrome.tabs.query({ url: ['http://*/*', 'https://*/*'] });
    for (const t of tabs) {
      chrome.scripting.executeScript({ target: { tabId: t.id, allFrames: true }, files: ['content.js'] }).catch(() => {});
    }
    openManager();
  }
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  await ready;
  if (info.menuItemId === 'sg-link' && info.linkUrl) {
    openDialog({ url: info.linkUrl, referrer: info.pageUrl || '' });
  } else if (info.menuItemId === 'sg-media') {
    const src = info.srcUrl || '';
    if (/^https?:/.test(src)) {
      openDialog({ url: src, referrer: info.pageUrl || '' });
    } else {
      const media = tab ? visibleMedia(tab.id) : [];
      if (media.length) openDialog(mediaToInfo(media[media.length - 1]));
      else {
        chrome.notifications.create({
          type: 'basic', iconUrl: 'icons/icon128.png', title: 'SwiftGet',
          message: t('This media is streamed. Play it for a few seconds, then use the "Download video" button or the toolbar popup.')
        });
      }
    }
  } else if (info.menuItemId === 'sg-all' && tab) {
    openLinksPage(tab, info.selectionText ? 'selection' : 'all');
  } else if (info.menuItemId === 'sg-manager') {
    openManager();
  }
});

async function openLinksPage(tab, mode) {
  let links = [];
  try {
    const res = await chrome.tabs.sendMessage(tab.id, { cmd: 'collectLinks', mode }, { frameId: 0 });
    links = (res && res.links) || [];
  } catch {
    const [r] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => [...document.links].map(a => ({ url: a.href, text: (a.textContent || '').trim().slice(0, 200) }))
    }).catch(() => [null]);
    links = (r && r.result) || [];
  }
  const token = newId();
  await chrome.storage.session.set({ ['links_' + token]: { links, referrer: tab.url, title: tab.title } });
  openPopupWindow(`links.html?t=${token}`, 900, 620);
}

// ---------------------------------------------------------------- messaging

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.target === 'engine') return;
  if (msg.from === 'engine') {
    onEngineEvent(msg);
    return;
  }
  if (!msg.cmd) return;
  handleCommand(msg, sender).then(
    res => sendResponse(res === undefined ? { ok: true } : res),
    err => sendResponse({ error: err.message || String(err) })
  );
  return true;
});

async function applySettings(patch) {
  settings = { ...settings, ...patch };
  settings.siteRules = cleanRules(settings.siteRules);
  typePatterns = fileTypePatterns(settings.fileTypes);
  setLanguage(settings.language);
  for (const [id, title] of MENUS) chrome.contextMenus.update(id, { title: t(title) }, () => chrome.runtime.lastError);
  await chrome.storage.local.set({ settings });
  speedTick();
  watchForUpdates();
  schedule();
  schedulerTick();
}

// Adds what is not in the list yet. Unfinished downloads come back as paused and start
// from the beginning, because a backup does not contain partial files.
async function importBackup(text) {
  const { settings: incoming, downloads: list } = readBackup(text);
  await applySettings(incoming);
  let added = 0;
  for (const r of list) {
    if (r.id && downloads.has(r.id)) continue;
    const rec = createRecord({ ...r.stream, ...r, checksum: r.expected, nameLocked: true });
    Object.assign(rec, {
      id: r.id || newId(), folder: r.folder, order: r.order ?? undefined, createdAt: r.createdAt || Date.now(), completedAt: r.completedAt,
      status: r.completed ? 'completed' : r.queued ? 'queued' : 'paused', imported: true
    });
    if (r.completed) Object.assign(rec, { downloaded: r.size || 0, localPath: r.localPath, check: r.check });
    rec.savePath = savePathFor(rec);
    downloads.set(rec.id, rec);
    broadcast({ type: 'update', rec });
    added++;
  }
  persist(true);
  return { added, skipped: list.length - added };
}

async function handleCommand(msg, sender) {
  await ready;
  switch (msg.cmd) {
    case 'list':
      return { downloads: [...downloads.values()], settings };
    case 'get':
      return { rec: downloads.get(msg.id) || null, settings };
    case 'add': {
      const rec = await addDownload(msg.info, msg.start !== false);
      return { id: rec.id };
    }
    case 'addMany': {
      for (const info of msg.items) await addDownload(info, msg.start !== false, true);
      persist(true);
      schedule();
      return { ok: true };
    }
    case 'pause':
      for (const id of [].concat(msg.id)) {
        byHand(id);
        await pauseDownload(id);
      }
      return;
    case 'resume':
      for (const id of [].concat(msg.id)) {
        byHand(id);
        await resumeDownload(id);
      }
      return;
    case 'finish':
      for (const id of [].concat(msg.id)) {
        byHand(id);
        await finishRecording(id);
      }
      return;
    case 'queue':
      for (const id of [].concat(msg.id)) {
        byHand(id);
        if (downloads.has(id)) await toQueue(downloads.get(id));
      }
      return;
    case 'pauseAll':
      for (const rec of [...downloads.values()]) {
        rec.scheduled = false;
        if (rec.retryAt) { await pauseDownload(rec.id); continue; }
        if (isRecording(rec)) { await finishRecording(rec.id); continue; }
        if (['connecting', 'downloading', 'waiting'].includes(rec.status) || inChrome(rec)) await pauseDownload(rec.id);
      }
      return;
    case 'resumeAll':
      for (const rec of [...downloads.values()].sort(byOrder)) {
        rec.scheduled = false;
        if (['paused', 'queued', 'error'].includes(rec.status)) await resumeDownload(rec.id);
      }
      return;
    case 'move':
      for (const rec of moveInLine(downloads.values(), [].concat(msg.id), msg.to)) update(rec);
      persist(true);
      return { line: lineUp(downloads.values()).map(r => r.id) };
    case 'duplicate': {
      const rec = settings.warnDuplicates && findDuplicate(downloads.values(), msg);
      if (!rec) return { rec: null };
      let item = null;
      if (rec.status === 'completed' && rec.chromeDownloadId) {
        // The first search makes Chrome look at the disk (at most every 10 seconds), the second has the answer.
        for (const wait of [300, 0]) {
          [item] = await chrome.downloads.search({ id: rec.chromeDownloadId }).catch(() => []);
          if (wait) await new Promise(done => setTimeout(done, wait));
        }
      }
      return { rec, exists: item ? item.exists : null };
    }
    case 'known': { // which of these are in the list already?
      const have = new Set([...downloads.values()].map(r => r.url));
      return { urls: msg.urls.filter(u => have.has(u)) };
    }
    case 'chime':
      return engine({ cmd: 'chime' });
    case 'getUpdate':
      return updateInfo();
    case 'checkUpdate':
      return lookForUpdate();
    case 'remove':
      await removeDownloads([].concat(msg.id), !!msg.deleteFile);
      return;
    case 'removeCompleted':
      await removeDownloads([...downloads.values()].filter(r => r.status === 'completed').map(r => r.id), false);
      return;
    case 'redownload':
      byHand(msg.id);
      await redownload(msg.id);
      return;
    case 'rename': {
      const rec = downloads.get(msg.id);
      if (rec && rec.diskName) throw new Error('This download is already being written to your folder and cannot be renamed');
      if (rec && rec.status !== 'completed') {
        rec.filename = sanitizeFilename(msg.filename);
        rec.nameLocked = true;
        rec.category = msg.category || categoryFor(rec.filename);
        rec.savePath = savePathFor(rec);
        update(rec, true);
      }
      return;
    }
    case 'openProgress':
      await openProgress(msg.id);
      return;
    case 'openManager':
      await openManager();
      return;
    case 'openBatch':
      await openPopupWindow('batch.html', 760, 600);
      return;
    case 'openDialog':
      await openDialog(msg.info || {});
      return;
    case 'getSettings':
      return { settings };
    case 'setSettings': {
      await applySettings(msg.settings);
      return { settings };
    }
    case 'relink':
      return relink(msg.id, msg.url, { restart: !!msg.restart });
    case 'waitForLink': {
      const rec = downloads.get(msg.id);
      if (!rec || !rec.pageUrl) throw new Error('The page of this download is not known');
      waitForLink(msg.id);
      await chrome.tabs.create({ url: rec.pageUrl });
      return;
    }
    case 'listLogins':
      return { logins: await listLogins() };
    case 'setLogin':
      return { host: await setLogin(msg.host, msg.user, msg.password, !!msg.remember) };
    case 'removeLogin':
      await removeLogin(msg.host);
      return;
    case 'export':
      return { backup: makeBackup(settings, downloads.values()) };
    case 'import':
      return importBackup(msg.text);
    case 'bypass':
      bypassUntil = Date.now() + 4000;
      chrome.storage.session.set({ bypassUntil });
      return;
    case 'getMedia': {
      const tabId = msg.tabId ?? (sender.tab && sender.tab.id);
      return { items: tabId !== undefined ? visibleMedia(tabId) : [], settings, labels: buttonLabels() };
    }
    case 'downloadMedia': {
      const tabId = msg.tabId ?? (sender.tab && sender.tab.id);
      const item = (mediaByTab.get(tabId) || []).find(i => i.key === msg.key);
      if (!item) throw new Error('Media item no longer available');
      await openDialog(mediaToInfo(item));
      return;
    }
    case 'getLog':
      return { log: logByTab.get(msg.tabId) || [] };
    case 'clearMedia': {
      mediaByTab.delete(msg.tabId);
      mediaChanged(msg.tabId);
      return;
    }
    case 'probe':
      return probeWithReferer(msg.url, msg.type, msg.referrer);
    default:
      throw new Error('Unknown command ' + msg.cmd);
  }
}
