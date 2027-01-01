// log.js — Stage 4 daily-log page (log.html), opened from the popup.
//
// LOCAL-FIRST (Stage 4 decision): this page reads this browser's finished
// session buckets (`sessions:YYYY-MM-DD`) straight from chrome.storage.local,
// so past days are fully usable offline and signed out. It does NOT yet pull
// cloud history from Supabase — showing other devices' days here is recorded
// in DECISIONS.md as a later item (it belongs with the Android stage, when
// there is a second device to show).
//
// Label fixes reuse labeler.js applyCorrection — the exact same code path
// as the popup's one-tap fix (per site, or per YouTube channel; retroactive
// relabeling; then a sync poke so the fix uploads).
//
// SECURITY NOTE: titles/domains come from web pages and are treated as
// hostile text. Every dynamic string is inserted with textContent (never
// innerHTML), same as popup.js.

import { LABEL_SET, applyCorrection, localDayKey } from './labeler.js';
import { SYNC_NOW_MESSAGE, SYNC_SOON_MESSAGE, loadSyncPanelState } from './sync.js';

// --- DOM refs ---
const dayPickerEl = document.getElementById('day-picker');
const prevDayButton = document.getElementById('prev-day');
const nextDayButton = document.getElementById('next-day');
const syncNowButton = document.getElementById('sync-now');
const syncStatusEl = document.getElementById('sync-status');
const dayTitleEl = document.getElementById('day-title');
const totalsEl = document.getElementById('totals');
const sessionsListEl = document.getElementById('sessions-list');
const sessionsEmptyEl = document.getElementById('sessions-empty');

// Compact button captions shared with the popup's fix buttons.
const LABEL_BUTTON_TEXT = { productive: 'Prod', neutral: 'Neut', distracting: 'Distr' };

// --- State ---
// The day being viewed, 'YYYY-MM-DD' local. Starts at today; the picker and
// prev/next buttons move it (never into the future).
let currentDay = localDayKey(Date.now());

// --- Small formatting helpers (same shapes as popup.js) ---

// 95_000 -> "2m", 5_400_000 -> "1h 30m", 3_600_000 -> "1h".
function fmtDuration(ms) {
  const minutes = Math.round(Math.max(0, ms) / 60_000);
  if (minutes < 1) return '<1m';
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours}h ${rest}m` : `${hours}h`;
}

// Clock time "09:12" for the session time range.
function fmtClock(timestamp) {
  return new Date(timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

// "Tuesday, 30 December 2026" for the day heading.
function prettyDay(dayKey) {
  const [year, month, day] = dayKey.split('-').map(Number);
  return new Date(year, month - 1, day).toLocaleDateString([], {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  });
}

// The day key `delta` days before/after `dayKey` (local calendar arithmetic;
// the Date constructor normalises month/year rollovers and DST).
function shiftDay(dayKey, delta) {
  const [year, month, day] = dayKey.split('-').map(Number);
  return localDayKey(new Date(year, month - 1, day + delta).getTime());
}

// --- Sync messaging (same protocol as popup.js) ---

// After a local edit (label fix), ask the worker to sync in ~30 s.
function pokeSyncSoon() {
  chrome.runtime.sendMessage({ type: SYNC_SOON_MESSAGE }).catch(() => {});
}

// Sync immediately and wait for the worker's summary.
async function syncNow() {
  try {
    return await chrome.runtime.sendMessage({ type: SYNC_NOW_MESSAGE });
  } catch {
    return null;
  }
}

// One-line sync status under the controls (signed-out / last synced / error).
async function renderSyncStatus() {
  const panel = await loadSyncPanelState();
  if (!panel.email) {
    syncStatusEl.textContent =
      'Signed out — this log is local to this browser. Sign in from the popup to sync.';
    return;
  }
  const state = panel.syncState || {};
  if (state.lastError) {
    syncStatusEl.textContent =
      `Sync problem: ${state.lastError}` +
      `${state.nextRetryAt ? ` — retrying after ${fmtClock(state.nextRetryAt)}` : ''}` +
      ` · ${panel.pendingCount} waiting`;
  } else if (state.lastSuccessAt) {
    syncStatusEl.textContent =
      `Last synced ${fmtClock(state.lastSuccessAt)}` +
      (panel.pendingCount ? ` · ${panel.pendingCount} waiting to sync` : '');
  } else {
    syncStatusEl.textContent = panel.pendingCount
      ? `${panel.pendingCount} session(s) waiting to sync.`
      : 'Not synced yet — sync runs automatically in the background.';
  }
}

syncNowButton.addEventListener('click', async () => {
  syncNowButton.disabled = true;
  await syncNow();
  syncNowButton.disabled = false;
  await renderSyncStatus().catch(() => {});
});

// Browser back online → sync as soon as possible (the worker also listens
// for the service-worker 'online' event; this covers the page side).
window.addEventListener('online', () => {
  syncNow().then(() => renderSyncStatus().catch(() => {}));
});

// --- Sessions list ---

// Fix a label from the log: identical semantics to the popup fix.
async function fixLabel(record, label) {
  try {
    await applyCorrection(record, label);
    pokeSyncSoon(); // Stage 4: upload the correction + relabeled sessions
  } catch (error) {
    syncStatusEl.textContent = `Could not save label: ${error.message}`;
  }
  await render();
}

// One finished-session row: time range, duration, source (domain), title,
// label + its source tag, matched topic when known, and the 3 fix buttons.
function buildSessionRow(record) {
  const row = document.createElement('li');
  row.className = 'session-row';

  const title = document.createElement('div');
  title.className = 'session-title';
  title.textContent = `${record.domain} · ${record.title || record.url || ''}`;
  title.title = record.title || record.url || '';

  const meta = document.createElement('div');
  meta.className = 'session-meta';

  // Time range + duration, e.g. "09:12–09:45 · 33m".
  const when = document.createElement('span');
  when.textContent = `${fmtClock(record.start)}–${fmtClock(record.end)} · ${fmtDuration(record.end - record.start)}`;
  meta.appendChild(when);

  // Where the label came from ('pending' = waiting for AI, as in the popup).
  const sourceTag = document.createElement('span');
  sourceTag.className = 'src-tag';
  sourceTag.textContent = record.labelSrc === 'ai-pending' ? 'pending' : record.labelSrc || 'neutral';
  meta.appendChild(sourceTag);

  // Stage 4: the active topic this session matched, when one did.
  if (record.topic) {
    const topicTag = document.createElement('span');
    topicTag.className = 'topic-tag';
    topicTag.textContent = `topic: ${record.topic}`;
    meta.appendChild(topicTag);
  }

  const buttons = document.createElement('span');
  buttons.className = 'label-btns';
  for (const label of LABEL_SET) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'mini label-btn' + (record.label === label ? ' is-active' : '');
    button.textContent = LABEL_BUTTON_TEXT[label];
    button.title = label === record.label ? `Labeled ${label}` : `Mark as ${label}`;
    button.addEventListener('click', () => fixLabel(record, label));
    buttons.appendChild(button);
  }
  meta.appendChild(buttons);

  row.append(title, meta);
  return row;
}

// The still-recording session (today only), shown in timeline position
// without label buttons — its label is decided when it ends.
function buildOpenRow(open) {
  const row = document.createElement('li');
  row.className = 'session-row';
  const title = document.createElement('div');
  title.className = 'session-title';
  title.textContent = `● ${open.domain} · ${open.title || open.url || ''}`;
  const meta = document.createElement('div');
  meta.className = 'session-meta';
  meta.textContent =
    `${fmtClock(open.start)}–now · ${fmtDuration(Date.now() - open.start)} so far` +
    ` — label decided when it ends`;
  row.append(title, meta);
  return row;
}

// Render the selected day: heading, per-label totals, then the timeline
// (oldest first, with today's open session in its chronological slot).
async function render() {
  const todayKey = localDayKey(Date.now());
  const isToday = currentDay === todayKey;
  dayPickerEl.value = currentDay;
  dayPickerEl.max = todayKey;
  nextDayButton.disabled = currentDay >= todayKey;
  dayTitleEl.textContent = prettyDay(currentDay) + (isToday ? ' (today)' : '');

  const bucketKey = `sessions:${currentDay}`;
  const stored = await chrome.storage.local.get([bucketKey, 'openSession']);
  const finished = (Array.isArray(stored[bucketKey]) ? stored[bucketKey] : [])
    .filter((r) => r && typeof r.start === 'number' && typeof r.end === 'number')
    .sort((a, b) => a.start - b.start);
  const open =
    isToday && stored.openSession && typeof stored.openSession === 'object' && stored.openSession.start
      ? stored.openSession
      : null;

  // Daily totals per label (finished sessions only).
  const totals = { productive: 0, neutral: 0, distracting: 0 };
  for (const record of finished) {
    const key = LABEL_SET.includes(record.label) ? record.label : 'neutral';
    totals[key] += Math.max(0, record.end - record.start);
  }
  totalsEl.hidden = finished.length === 0;
  if (finished.length > 0) {
    totalsEl.textContent =
      `${fmtDuration(totals.productive)} productive · ` +
      `${fmtDuration(totals.neutral)} neutral · ${fmtDuration(totals.distracting)} distracting`;
  }

  sessionsListEl.textContent = '';
  let insertedOpen = false;
  for (const record of finished) {
    if (open && !insertedOpen && open.start < record.start) {
      sessionsListEl.appendChild(buildOpenRow(open));
      insertedOpen = true;
    }
    sessionsListEl.appendChild(buildSessionRow(record));
  }
  if (open && !insertedOpen) sessionsListEl.appendChild(buildOpenRow(open));

  sessionsEmptyEl.hidden = finished.length > 0 || !!open;
}

// --- Day navigation ---

prevDayButton.addEventListener('click', () => {
  currentDay = shiftDay(currentDay, -1);
  render().catch(() => {});
});

nextDayButton.addEventListener('click', () => {
  const next = shiftDay(currentDay, 1);
  if (next <= localDayKey(Date.now())) currentDay = next; // never future days
  render().catch(() => {});
});

dayPickerEl.addEventListener('change', () => {
  // Accept only well-formed day keys, clamped to today.
  if (/^\d{4}-\d{2}-\d{2}$/.test(dayPickerEl.value)) {
    const todayKey = localDayKey(Date.now());
    currentDay = dayPickerEl.value > todayKey ? todayKey : dayPickerEl.value;
  }
  render().catch(() => {});
});

// --- Live refresh ---
// The tracker may finish a session while this page is open, and the worker
// updates syncState after each run. Coalesce bursts like the popup does.
let renderTimer = null;
let syncRenderTimer = null;
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  const keys = Object.keys(changes);

  const sessionsRelevant = keys.some(
    (key) => key === `sessions:${currentDay}` || key === 'openSession'
  );
  if (sessionsRelevant && !renderTimer) {
    renderTimer = setTimeout(() => {
      renderTimer = null;
      render().catch(() => {});
    }, 150);
  }

  const syncRelevant = keys.some((key) =>
    ['syncState', 'knownAccounts', 'attributionDecision', 'supabaseSession'].includes(key)
  );
  if (syncRelevant && !syncRenderTimer) {
    syncRenderTimer = setTimeout(() => {
      syncRenderTimer = null;
      renderSyncStatus().catch(() => {});
    }, 150);
  }
});

// --- Startup ---
render().catch(() => {});
renderSyncStatus().catch(() => {});
// Opening the log is a sync trigger too (same cadence as opening the popup).
syncNow().then(() => renderSyncStatus().catch(() => {}));
