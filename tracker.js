// tracker.js — Stage 2 session engine (imported by background.js).
//
// It records LOCAL sessions for the active tab of the focused window:
//   { domain, url, title, start, end, reason }   (times are epoch-ms)
// Stage 3 adds: label + labelSrc (from labeler.js) and, on YouTube,
// channel (the channel id/handle reported by content.js).
//
// Rules implemented here (see content.js for the page-side signals):
//   * A session is open only for the active http(s) tab of the focused window.
//   * Reading time needs input (scroll / mouse / typing). If no input arrives
//     for IDLE_TIMEOUT_MINUTES (config.js, default 3), the session ends AT THE
//     LAST INPUT, not at the moment the timer fires.
//   * A playing video needs no input. Pausing returns the session to the
//     normal idle rule, counting from the pause moment.
//   * Tab switch, navigation, window blur/close, screen lock and tab close
//     end the session immediately.
//   * The open session is persisted to chrome.storage.local on every confirmed
//     activity. If the browser closes or this worker dies mid-session, the
//     recovered session is closed at the LAST CONFIRMED ACTIVITY — never at
//     the time of restart. That is a hard requirement of Stage 2.
//
// Everything is event-driven: Chrome API events, content-script messages and
// a one-shot alarm re-armed on each activity. No per-second timers, and this
// worker is free to sleep between events — alarms and messages wake it, and
// startup reconciliation (below) repairs any state it missed while asleep.
//
// Finished sessions are stored grouped by day (one storage key per day,
// `sessions:YYYY-MM-DD` of the session's start), so finishing a session only
// rewrites today's small bucket, never the whole history. At most
// MAX_FINISHED_SESSIONS are kept; the oldest days are dropped whole.

// Settings come LIVE from settings.js (see its header): config.js is an
// optional gitignored override and may not exist in a fresh clone —
// statically importing it here used to abort the whole worker at load.
import { settings } from './settings.js';
// Stage 3: the labeling pipeline (corrections → rules → cache → AI) lives in
// labeler.js and is shared with the popup. The tracker only asks it to label
// each finished record (and, best-effort, to upgrade it with AI right after).
import {
  classifySync,
  loadLabelContext,
  localDayKey,
  patchRecordInBucket,
  tryAiUpgrade,
} from './labeler.js';
// Stage 4: after a record is stored locally, ask the sync engine to upload
// it shortly (30 s later, coalesced) — tracker itself never talks to the
// network, it just pokes sync.js. Importing sync.js here is safe: sync.js
// imports labeler.js only, never tracker.js, so there is no cycle.
import { scheduleSyncSoon } from './sync.js';

// Read the idle timeout at CALL time (not import time): background.js kicks
// off loadLocalSettings() at startup, and an already-running worker may arm
// its first alarm before a custom config.js has loaded. Falling back to the
// 3-minute default keeps tracking working with no config file at all.
function idleTimeoutMs() {
  const configuredMinutes = Number(settings.IDLE_TIMEOUT_MINUTES);
  return Number.isFinite(configuredMinutes) && configuredMinutes > 0
    ? configuredMinutes * 60_000
    : 3 * 60_000; // 3 minutes, the Stage 2 default
}

// --- Storage layout (chrome.storage.local keys) ----------------------------
// 'supabaseSession'  — Stage 1 auth (owned by background.js, untouched here)
// 'openSession'      — the session currently being recorded (see shape below)
// 'sessionsTotal'    — running count of finished sessions (for the cap)
// 'sessions:YYYY-MM-DD' — finished sessions started on that local day
const OPEN_SESSION_KEY = 'openSession';
const FINISHED_TOTAL_KEY = 'sessionsTotal';
const DAY_BUCKET_PREFIX = 'sessions:';

// Keep at most this many finished sessions (20,000 ≈ a few MB — far under
// Chrome's 10 MB local-storage quota; see SETUP.md for the estimate).
const MAX_FINISHED_SESSIONS = 20_000;

// Sessions shorter than this are artifacts (e.g. a session started by a
// background wake-up that never saw real input) and are silently dropped.
const MIN_SESSION_MS = 1_000;

// When a video was playing, the content script heartbeats every 60s. A
// recovered video session is therefore only "stale" after the idle timeout
// PLUS this grace — otherwise we'd cut off a movie every time the worker
// wakes for a heartbeat. Must stay larger than content.js's 60s heartbeat.
const VIDEO_RECOVERY_GRACE_MS = 120_000;

// Bounds that keep a single crazy page (megabyte URL, endless title) from
// blowing the storage quota; domain + start/end stay intact regardless.
const MAX_URL_CHARS = 2_048;
const MAX_TITLE_CHARS = 500;

// One-shot alarm name used for the idle check. Alarms persist across worker
// restarts and wake the worker — unlike setTimeout, which dies with it.
const IDLE_ALARM_NAME = 'voidless-idle-check';

// chrome.idle detection interval (seconds): how quickly Chrome tells us the
// user went idle/locked. 60s is plenty because lock events matter, and the
// fine-grained 3-minute rule is handled by our own alarm below.
const LOCK_DETECTION_INTERVAL_S = 60;

// --- In-memory state --------------------------------------------------------
// `current` mirrors the persisted open session plus live-only fields:
//   { tabId, windowId, domain, url, title, start, lastActivity, videoPlaying }
// `lastActivity` = last CONFIRMED user activity (content-script ping,
// play/pause/heartbeat). It is persisted on every update — that persistence
// is what makes crash recovery end at the right time.
let current = null;

// The window Chrome reports as focused (chrome.windows.WINDOW_ID_NONE = -1
// when no Chrome window is focused, e.g. the user is in another app).
let focusedWindowId = -1;

// Resolves once startup reconciliation has run. Every event handler awaits
// this first, so events that arrive during the brief startup window are
// processed in the correct order (reconcile first, then the event).
let ready = Promise.resolve();

// --- Small helpers ----------------------------------------------------------

// Only http(s) pages are tracked (Stage 2 decision): content scripts cannot
// run on chrome:// pages or the Web Store, so input there is undetectable.
function isTrackableUrl(url) {
  return typeof url === 'string' && /^https?:\/\//i.test(url);
}

// Hostname for display/sync later, e.g. "www.youtube.com". Never throws.
function domainOf(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

function bounded(text, maxChars) {
  return typeof text === 'string' ? text.slice(0, maxChars) : '';
}

// Stage 4: a stable UUID for each finished record. This id is the primary
// key in the Supabase sessions table, and uploading is an upsert on it —
// that is what makes sync exactly-once: retrying an upload re-sends the same
// id and the server updates that one row instead of inserting a copy.
function newRecordId() {
  return globalThis.crypto?.randomUUID
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

// Stage 4: which account (if any) the user was signed into when this session
// finished. Stored on the record as `account` (an email, or null when signed
// out). sync.js uses it for attribution: a record may only ever upload to
// its own account, and untagged (null) records are the only ambiguous ones.
async function currentAccountEmail() {
  const stored = await chrome.storage.local.get('supabaseSession');
  const email = stored.supabaseSession?.email;
  return typeof email === 'string' && email ? email : null;
}

// URL without its #fragment. Two URLs equal after stripping are the same
// page — only the in-page anchor changed (B2).
function withoutHash(url) {
  const i = url.indexOf('#');
  return i === -1 ? url : url.slice(0, i);
}

// Local calendar day of a timestamp -> bucket key, e.g. sessions:2026-12-30.
// ISO dates sort lexicographically, which the pruning logic relies on.
function dayBucketKey(timestamp) {
  const d = new Date(timestamp);
  const pad = (n) => String(n).padStart(2, '0');
  return `${DAY_BUCKET_PREFIX}${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

// A channel identity from the content script is "channel/<id>" (the full
// path segment from the channel link) or a handle ("@name..."). Anything
// else is ignored. Length-capped like titles.
function sanitizeChannel(value) {
  if (typeof value !== 'string') return null;
  const channel = value.trim().slice(0, 64);
  return /^(channel\/[A-Za-z0-9_\-]+|@[A-Za-z0-9_.\-]+)$/.test(channel) ? channel : null;
}

// Trust, but clamp, timestamps arriving from the content script: they should
// be "now" on this same machine, but a buggy page must not poison the record.
function sanitizeTimestamp(value) {
  const now = Date.now();
  const t = Number(value);
  return Number.isFinite(t) ? Math.min(Math.max(t, 0), now + 1000) : now;
}

// Run an async handler, turning rejections into console warnings instead of
// unhandled-rejection noise in the service-worker console.
function safely(fn) {
  return async (...args) => {
    try {
      await fn(...args);
    } catch (error) {
      console.warn('[Voidless tracker]', error);
    }
  };
}

// --- Persistence ------------------------------------------------------------

// Persist the open session. Called on start and on every confirmed activity;
// writes are small (one record) and at most one per 30s of activity.
async function saveOpenSession() {
  if (!current) return;
  try {
    await chrome.storage.local.set({ [OPEN_SESSION_KEY]: current });
  } catch (error) {
    // Storage quota problems must never crash tracking.
    console.warn('[Voidless tracker] could not save open session', error);
  }
}

// Total sessions stored. The counter key is the fast path; if it is missing
// (crash between bucket write and counter write) we recount from the buckets.
async function readFinishedTotal(storedValue) {
  if (typeof storedValue === 'number') return storedValue;
  const all = await chrome.storage.local.get(null);
  let total = 0;
  for (const [key, value] of Object.entries(all)) {
    if (key.startsWith(DAY_BUCKET_PREFIX) && Array.isArray(value)) total += value.length;
  }
  return total;
}

// Drop whole oldest day-buckets until the count fits the target. Buckets are
// visited oldest-first (lexicographic = chronological for ISO dates). Runs
// rarely — only when the cap is crossed or the quota is exhausted.
async function pruneOldestBuckets(targetTotal, knownTotal) {
  const all = await chrome.storage.local.get(null);
  const bucketKeys = Object.keys(all)
    .filter((key) => key.startsWith(DAY_BUCKET_PREFIX) && Array.isArray(all[key]))
    .sort();
  let total =
    typeof knownTotal === 'number'
      ? knownTotal
      : bucketKeys.reduce((sum, key) => sum + all[key].length, 0);

  for (const key of bucketKeys) {
    if (total <= targetTotal) break;
    await chrome.storage.local.remove(key);
    total -= all[key].length;
  }
  await chrome.storage.local.set({ [FINISHED_TOTAL_KEY]: total });
  return total;
}

// Append one finished record to its day bucket and bump the counter.
// Only today's bucket is read and rewritten — never the whole history.
async function appendRecordCore(record) {
  const key = dayBucketKey(record.start);
  const stored = await chrome.storage.local.get([key, FINISHED_TOTAL_KEY]);
  const bucket = Array.isArray(stored[key]) ? stored[key] : [];
  bucket.push(record);
  await chrome.storage.local.set({ [key]: bucket });

  const total = (await readFinishedTotal(stored[FINISHED_TOTAL_KEY])) + 1;
  await chrome.storage.local.set({ [FINISHED_TOTAL_KEY]: total });
  if (total > MAX_FINISHED_SESSIONS) {
    await pruneOldestBuckets(MAX_FINISHED_SESSIONS, total);
  }
}

// Append with one quota-recovery retry: if storage is full, free the oldest
// half and try again; if it still fails, drop the record rather than crash.
async function appendFinishedRecord(record) {
  try {
    await appendRecordCore(record);
  } catch (error) {
    console.warn('[Voidless tracker] append failed, pruning oldest days', error);
    await pruneOldestBuckets(Math.floor(MAX_FINISHED_SESSIONS / 2)).catch(() => {});
    try {
      await appendRecordCore(record);
    } catch (retryError) {
      console.warn('[Voidless tracker] dropping record after retry failed', retryError);
    }
  }
}

// Turn an open session into a finished record, store it, then clear the open
// slot. Order matters: append first, clear second — a crash in between can
// duplicate a record on recovery, but a lost record is worse.
async function finishOpenSession(open, reason, endAt) {
  const record = {
    // Stage 4 fields: `id` is the sync primary key, `account` the signer at
    // finish time (see helpers above). `topic` is filled in below.
    id: newRecordId(),
    account: null,
    domain: open.domain,
    url: open.url,
    title: open.title,
    start: open.start,
    end: endAt,
    reason,
  };
  if (open.channel) record.channel = open.channel;
  if (record.end - record.start >= MIN_SESSION_MS) {
    // Stage 3 labeling, judged against the topics active on the START day.
    // Local stages (corrections → rules → cache) decide immediately; if they
    // can't, the record is stored as provisional neutral/'ai-pending' and an
    // AI upgrade is attempted right after (best-effort — the popup backfill
    // retries anything the sleeping worker didn't finish).
    const ctx = await loadLabelContext(localDayKey(record.start));
    const decided = classifySync(record, ctx);
    if (decided) {
      record.label = decided.label;
      record.labelSrc = decided.labelSrc;
      // Stage 4: remember which active topic this session matched (if any).
      // An AI upgrade later patches `topic` in alongside the label, and a
      // user correction leaves it as-is (see labeler.js applyCorrection).
      record.topic = decided.topic || null;
    } else {
      record.label = 'neutral'; // provisional until the AI stage answers
      record.labelSrc = 'ai-pending';
      record.topic = null;
    }
    // Stage 4: stamp attribution before the record hits storage, so it is
    // never ambiguous which account a session belongs to.
    record.account = await currentAccountEmail();
    await appendFinishedRecord(record);
    if (!decided) scheduleAiUpgrade(record, ctx);
    // Stage 4: offline-first upload, ~30 s from now (coalesced by alarm
    // name). Local storage stays the source of truth — if the upload fails
    // or never happens (signed out, offline), later triggers retry it.
    try {
      scheduleSyncSoon();
    } catch {
      // Sync must never break tracking; a later trigger will retry anyway.
    }
  }
  await chrome.storage.local.remove(OPEN_SESSION_KEY);
}

// Fire-and-forget AI upgrade for a just-stored pending record: ask the Edge
// Function, then patch the label into its day bucket. Deliberately NOT
// awaited by the caller — the worker may fall asleep mid-flight, which is
// fine: the record stays 'ai-pending' and the popup backfill retries it.
function scheduleAiUpgrade(record, ctx) {
  tryAiUpgrade(record, ctx)
    .then((ai) => (ai ? patchRecordInBucket(record, ai) : undefined))
    .catch(() => {});
}

// --- Session lifecycle ------------------------------------------------------

// (Re)arm the one-shot idle alarm for the moment the idle window expires.
// Chrome alarms cannot fire sooner than ~30s, so if we are somehow armed for
// less than that, the handler simply re-checks and re-arms (see onAlarmFired).
function armIdleAlarm() {
  if (!current || current.videoPlaying) return;
  const remainingMs = current.lastActivity + idleTimeoutMs() - Date.now();
  const delayInMinutes = Math.max(remainingMs / 60_000, 0.5);
  chrome.alarms.create(IDLE_ALARM_NAME, { delayInMinutes });
}

function clearIdleAlarm() {
  chrome.alarms.clear(IDLE_ALARM_NAME);
}

// Start tracking a tab (assumes any previous session was already ended).
// `startAt` is normally now; a content-script ping that resumes tracking
// after an idle-ended session passes its own activity timestamp instead.
async function startSessionForTab(tab, startAt = Date.now()) {
  if (!tab || !isTrackableUrl(tab.url)) return;
  // Compare the BOUNDED url (B4): stored urls are truncated at MAX_URL_CHARS,
  // so comparing against the raw tab.url would never match for very long
  // URLs and their sessions would fragment on every restart.
  if (current && current.tabId === tab.id && current.url === bounded(tab.url, MAX_URL_CHARS)) return;
  current = {
    tabId: tab.id,
    windowId: tab.windowId,
    domain: domainOf(tab.url),
    url: bounded(tab.url, MAX_URL_CHARS),
    title: bounded(tab.title, MAX_TITLE_CHARS),
    start: startAt,
    lastActivity: startAt,
    videoPlaying: false,
    // Stage 3: YouTube channel id/handle, filled in when the content script
    // reports it (null everywhere else). Persisted with the open session so
    // crash recovery keeps it.
    channel: null,
  };
  await saveOpenSession();
  armIdleAlarm();
}

// End whatever session is open, at the given moment, for the given reason.
// Clears in-memory state first so racing events can't double-end it.
async function endCurrentSession(reason, endAt) {
  if (!current) return;
  const open = current;
  current = null;
  clearIdleAlarm();
  await finishOpenSession(open, reason, endAt);
}

// Record confirmed activity: move lastActivity forward (never backward),
// persist it (this is what crash recovery reads), and re-arm the idle alarm.
async function noteActivity(at) {
  if (!current) return;
  if (at <= current.lastActivity) return;
  current.lastActivity = at;
  await saveOpenSession();
  if (!current.videoPlaying) armIdleAlarm();
}

// --- Startup reconciliation -------------------------------------------------
// Runs once per worker start. Its critical job: if storage holds an open
// session from a previous worker/browser lifetime, decide whether it is
// still live (worker merely slept) or dead (browser closed / worker died).
// Dead sessions are finished at their persisted lastActivity — the last
// CONFIRMED activity — never at the current time.
async function reconcileOnStartup() {
  // Ask Chrome to report "locked" promptly for the screen-lock rule.
  if (chrome.idle?.setDetectionInterval) {
    chrome.idle.setDetectionInterval(LOCK_DETECTION_INTERVAL_S);
  }

  const stored = await chrome.storage.local.get(OPEN_SESSION_KEY);
  const dangling = stored[OPEN_SESSION_KEY];
  if (dangling && typeof dangling.lastActivity === 'number') {
    const graceMs = dangling.videoPlaying ? VIDEO_RECOVERY_GRACE_MS : 0;
    const stale = Date.now() - dangling.lastActivity > idleTimeoutMs() + graceMs;
    if (stale) {
      await finishOpenSession(dangling, 'restart_recovery', dangling.lastActivity);
    } else {
      current = dangling; // recent enough: resume the same session
    }
  }

  // Where is the user right now? Only the FOCUSED window counts — if the
  // user is in another app, start nothing until Chrome regains focus.
  const windows = await chrome.windows.getAll({ windowTypes: ['normal'] });
  const focused = windows.find((w) => w.focused);
  focusedWindowId = focused ? focused.id : chrome.windows.WINDOW_ID_NONE;
  if (!focused) return;

  const [tab] = await chrome.tabs.query({ active: true, windowId: focused.id });
  if (!tab) return;

  // The resumed session is for a different page than the one now visible
  // (user navigated/switched while we slept): close it at its last confirmed
  // activity, per the recovery rule, then track what is actually on screen.
  // Bounded comparison for the same reason as in startSessionForTab (B4).
  if (current && (current.tabId !== tab.id || current.url !== bounded(tab.url, MAX_URL_CHARS))) {
    await endCurrentSession('restart_recovery', current.lastActivity);
  }

  if (!current) {
    await startSessionForTab(tab);
  } else {
    // Same page resumed: refresh the title in case it changed while asleep,
    // and make sure the idle alarm is armed for the remaining window.
    const freshTitle = bounded(tab.title, MAX_TITLE_CHARS);
    if (freshTitle && freshTitle !== current.title) {
      current.title = freshTitle;
      await saveOpenSession();
    }
    if (!current.videoPlaying) armIdleAlarm();
  }
}

// --- Chrome event handlers --------------------------------------------------
// End-times policy: "stopped because you left" events (tab switch, blur,
// lock, tab/window close, navigation) end at the moment of leaving. The two
// exceptions — idle timeout and restart recovery — end at lastActivity,
// because no user action marks the end there.

async function handleTabActivated(tabId, windowId) {
  if (current && current.tabId !== tabId) {
    await endCurrentSession('tab_switch', Date.now());
  }
  if (windowId !== focusedWindowId || current) return;
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (tab) await startSessionForTab(tab);
}

async function handleTabUpdated(tabId, changeInfo, tab) {
  if (!current || tabId !== current.tabId) return;
  if (!tab.active || tab.windowId !== focusedWindowId) return;
  if (changeInfo.url) {
    const nextUrl = bounded(changeInfo.url, MAX_URL_CHARS); // B4: compare bounded forms
    if (nextUrl !== current.url && withoutHash(nextUrl) === withoutHash(current.url)) {
      // Hash-only jump (table-of-contents anchor, etc.): same page (B2).
      // Keep the session; just track the new URL and fall through to the
      // title refresh below.
      current.url = nextUrl;
      await saveOpenSession();
    } else if (nextUrl !== current.url) {
      // Real navigation to a new page: close this session, open the next.
      // (A reload of the same URL keeps the session — only title refreshes.)
      await endCurrentSession('navigation', Date.now());
      await startSessionForTab(tab);
      return; // the new session already carries the tab's current title
    }
  }
  if (changeInfo.title && current && changeInfo.title !== current.title) {
    current.title = bounded(changeInfo.title, MAX_TITLE_CHARS);
    await saveOpenSession();
  }
}

async function handleTabRemoved(tabId) {
  if (current && current.tabId === tabId) {
    await endCurrentSession('tab_closed', Date.now());
  }
}

async function handleWindowFocusChanged(windowId) {
  focusedWindowId = windowId;
  if (windowId === chrome.windows.WINDOW_ID_NONE) {
    // All Chrome windows lost focus (user switched to another app).
    await endCurrentSession('window_blur', Date.now());
    return;
  }
  if (current && current.windowId !== windowId) {
    await endCurrentSession('window_blur', Date.now());
  }
  if (!current) {
    const [tab] = await chrome.tabs.query({ active: true, windowId });
    if (tab) await startSessionForTab(tab);
  }
}

async function handleWindowRemoved(windowId) {
  if (current && current.windowId === windowId) {
    await endCurrentSession('window_closed', Date.now());
  }
}

// Screen lock (and only lock) ends the session: an "idle" transition is
// already handled more precisely by our own alarm + lastActivity tracking.
async function handleIdleStateChanged(state) {
  if (state === 'locked') {
    await endCurrentSession('locked', Date.now());
  }
}

async function handleAlarmFired(alarm) {
  if (alarm.name !== IDLE_ALARM_NAME || !current || current.videoPlaying) return;
  if (Date.now() - current.lastActivity >= idleTimeoutMs()) {
    // End AT THE LAST INPUT — the time spent sitting idle is not counted.
    await endCurrentSession('idle', current.lastActivity);
  } else {
    // Fired early (Chrome clamps sub-30s delays): re-arm for the remainder.
    armIdleAlarm();
  }
}

// --- Content-script messages --------------------------------------------------
// content.js sends { type, at } only. The sender tab tells us WHERE the
// activity happened; we only accept signals from the tracked session's tab
// (or, when no session is open, from the active tab of the focused window
// resuming activity). Signals from background tabs are ignored — a video
// playing in a tab you are not looking at must not count.

const CONTENT_MESSAGE_TYPES = new Set([
  'ACTIVITY',
  'VIDEO_PLAYING',
  'VIDEO_PAUSED',
  'VIDEO_HEARTBEAT',
  'YT_CHANNEL', // Stage 3: YouTube channel id/handle from content.js
]);

async function handleContentMessage(message, sender) {
  const tab = sender.tab;
  if (!tab || tab.id == null) return;
  const at = sanitizeTimestamp(message.at);
  const isTrackedTab = current && tab.id === current.tabId;
  const isResumableTab = !current && tab.active && tab.windowId === focusedWindowId;

  switch (message.type) {
    case 'ACTIVITY': {
      if (isTrackedTab) {
        await noteActivity(at);
      } else if (isResumableTab) {
        // First input after an idle-ended session: begin a fresh session
        // starting at that input, not at some earlier page-open time.
        await startSessionForTab(tab, at);
      }
      break;
    }
    case 'VIDEO_PLAYING': {
      if (isTrackedTab) {
        current.videoPlaying = true;
        if (at > current.lastActivity) current.lastActivity = at;
        await saveOpenSession();
        clearIdleAlarm(); // playing video needs no input; idle rule suspended
      } else if (isResumableTab) {
        await startSessionForTab(tab, at);
        if (current) {
          current.videoPlaying = true;
          await saveOpenSession();
          clearIdleAlarm();
        }
      }
      break;
    }
    case 'VIDEO_HEARTBEAT': {
      // "Still playing at time `at`" — keeps lastActivity (and therefore the
      // recovery end-point) fresh during long videos, at 1 write/minute.
      if (isTrackedTab && current.videoPlaying) await noteActivity(at);
      break;
    }
    case 'VIDEO_PAUSED': {
      if (isTrackedTab && current.videoPlaying) {
        current.videoPlaying = false;
        // The pause moment becomes the last confirmed activity: from here
        // the ordinary idle rule applies, so paused time does not count.
        if (at > current.lastActivity) current.lastActivity = at;
        await saveOpenSession();
        armIdleAlarm();
      }
      break;
    }
    case 'YT_CHANNEL': {
      // Stage 3: content.js identified this video's channel. Store it on the
      // open session (persisted, so recovery keeps it) for labeling and for
      // per-channel corrections. Same sender guards as ACTIVITY.
      const channel = sanitizeChannel(message.channel);
      if (!channel) break;
      if (isTrackedTab) {
        if (current.channel !== channel) {
          current.channel = channel;
          await saveOpenSession();
        }
      } else if (isResumableTab) {
        await startSessionForTab(tab, at);
        if (current && current.channel !== channel) {
          current.channel = channel;
          await saveOpenSession();
        }
      }
      break;
    }
  }
}

// --- Wiring -----------------------------------------------------------------

// Register every listener synchronously (Chrome requires this during worker
// startup so no event is missed), then run reconciliation. Every handler
// awaits `ready` before touching state, preserving event order.
function registerListeners() {
  chrome.tabs.onActivated.addListener(
    safely(async ({ tabId, windowId }) => {
      await ready;
      await handleTabActivated(tabId, windowId);
    })
  );
  chrome.tabs.onUpdated.addListener(
    safely(async (tabId, changeInfo, tab) => {
      await ready;
      await handleTabUpdated(tabId, changeInfo, tab);
    })
  );
  chrome.tabs.onRemoved.addListener(
    safely(async (tabId) => {
      await ready;
      await handleTabRemoved(tabId);
    })
  );
  chrome.windows.onFocusChanged.addListener(
    safely(async (windowId) => {
      await ready;
      await handleWindowFocusChanged(windowId);
    })
  );
  chrome.windows.onRemoved.addListener(
    safely(async (windowId) => {
      await ready;
      await handleWindowRemoved(windowId);
    })
  );
  if (chrome.idle?.onStateChanged) {
    chrome.idle.onStateChanged.addListener(
      safely(async (state) => {
        await ready;
        await handleIdleStateChanged(state);
      })
    );
  }
  chrome.alarms.onAlarm.addListener(
    safely(async (alarm) => {
      await ready;
      await handleAlarmFired(alarm);
    })
  );
  // Coexists with background.js's auth listener: message types are disjoint
  // (auth listens for SIGN_IN/GET_SESSION), and we never send a response
  // (content.js doesn't wait for one), so we don't return true here.
  chrome.runtime.onMessage.addListener((message, sender) => {
    if (!CONTENT_MESSAGE_TYPES.has(message?.type)) return;
    safely(async () => {
      await ready;
      await handleContentMessage(message, sender);
    })();
  });
}

// Called once from background.js at worker startup.
export function initTracker() {
  registerListeners();
  ready = safely(reconcileOnStartup)();
  return ready;
}
