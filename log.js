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
// Stage 6: pure score math (score.js — no UI/storage code inside it). This
// page loads the local records, calls these functions, and displays results.
import {
  groupByWeek,
  overallScore,
  weeklyReport,
  weekKeyForDayKey,
} from './score.js';

// --- DOM refs ---
const dayPickerEl = document.getElementById('day-picker');
const prevDayButton = document.getElementById('prev-day');
const nextDayButton = document.getElementById('next-day');
const syncNowButton = document.getElementById('sync-now');
const syncStatusEl = document.getElementById('sync-status');
const dayTitleEl = document.getElementById('day-title');
const totalsEl = document.getElementById('totals');
// Stage 6 weekly-report refs (filled by renderWeekReport below).
const weekTitleEl = document.getElementById('week-title');
const weekScoreLineEl = document.getElementById('week-score-line');
const overallLineEl = document.getElementById('overall-line');
const weekDeltaEl = document.getElementById('week-delta');
const topDistractingEl = document.getElementById('top-distracting');
const topDistractingEmptyEl = document.getElementById('top-distracting-empty');
const worstDaysEl = document.getElementById('worst-days');
const worstDaysEmptyEl = document.getElementById('worst-days-empty');
const pastWeeksEl = document.getElementById('past-weeks');
const pastWeeksEmptyEl = document.getElementById('past-weeks-empty');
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

// Stage 6: one-decimal percentage for weekly/overall lines, e.g. "62.5%".
// The overall LETTER grade comes from score.js's exact ratio, never from
// this rounded string (79.96% rounds to "80.0%" but is still a B).
function fmtPercent(ratio) {
  return ratio === null || ratio === undefined ? '—' : `${(ratio * 100).toFixed(1)}%`;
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

// --- Stage 6: all-records cache + weekly report ---

// The weekly report needs more than the selected day: the previous week
// (for the change line), every past week (for the weeks list), and all
// recorded time (for the overall grade). So this page loads every finished
// record once and caches the flat list; day navigation then recomputes
// instantly. The cache is dropped on any sessions-bucket storage change
// (see the listener below) and after a label fix, so scores — always
// recomputed from records, never cached themselves — can never go stale.
let recordsCache = null;

async function loadAllRecords() {
  if (recordsCache) return recordsCache;
  const all = await chrome.storage.local.get(null);
  const records = [];
  for (const [key, value] of Object.entries(all)) {
    if (key.startsWith('sessions:') && Array.isArray(value)) records.push(...value);
  }
  recordsCache = records;
  return records;
}

// Render the weekly report for the SELECTED DAY'S week. Weeks show a
// percentage only (no weekly letter); the letter grade shown here is the
// OVERALL grade from all recorded time. The current week carries an
// "(in progress)" marker because it is still accumulating time.
async function renderWeekReport(allRecords) {
  const weekKey = weekKeyForDayKey(currentDay);
  const report = weeklyReport(allRecords, weekKey, Date.now());
  const overall = overallScore(allRecords);

  weekTitleEl.textContent = report.startKey
    ? `Week of ${prettyDay(report.startKey)} – ${prettyDay(report.endKey)}${report.isCurrentWeek ? ' (in progress)' : ''}`
    : 'Weekly report';

  // This week's percentage (or its empty state).
  weekScoreLineEl.textContent =
    report.score.totalMs > 0
      ? `Week score: ${fmtPercent(report.score.ratio)} · ` +
        `${fmtDuration(report.score.productiveMs)} productive of ${fmtDuration(report.score.totalMs)} active · ` +
        `${fmtDuration(report.score.neutralMs)} neutral · ${fmtDuration(report.score.distractingMs)} distracting`
      : 'Week score: no finished sessions in this week yet.';

  // Overall grade from ALL recorded time (the only letter grade shown).
  overallLineEl.textContent =
    overall.totalMs > 0
      ? `Overall (all recorded time): ${fmtPercent(overall.ratio)} · Grade ${overall.grade} · ` +
        `${fmtDuration(overall.productiveMs)} productive of ${fmtDuration(overall.totalMs)}`
      : 'Overall: no recorded time yet.';

  // Change vs. last week, in percentage points — only when both weeks have
  // data; otherwise say so plainly instead of inventing a delta.
  if (report.deltaPoints !== null) {
    const sign = report.deltaPoints > 0 ? '+' : '';
    const arrow = report.deltaPoints > 0 ? '↑' : report.deltaPoints < 0 ? '↓' : '→';
    weekDeltaEl.textContent =
      `Change from last week (${prettyDay(report.previousWeekKey)}): ${arrow} ${sign}${report.deltaPoints.toFixed(1)} points`;
  } else if (report.previousScore.totalMs > 0 && report.score.totalMs === 0) {
    weekDeltaEl.textContent =
      `Last week: ${fmtPercent(report.previousScore.ratio)} — this week has no finished sessions yet to compare.`;
  } else {
    weekDeltaEl.textContent = 'Change from last week: no data for last week.';
  }

  // Top distracting sources (most distracting minutes first, top 5).
  topDistractingEl.textContent = '';
  for (const source of report.topDistracting.slice(0, 5)) {
    const item = document.createElement('li');
    item.textContent =
      `${source.label} — ${fmtDuration(source.distractingMs)} distracting · ` +
      `${source.sessions} session${source.sessions === 1 ? '' : 's'}`;
    topDistractingEl.appendChild(item);
  }
  topDistractingEmptyEl.hidden = report.topDistracting.length > 0;

  // Worst days (most distracting minutes first, top 5).
  worstDaysEl.textContent = '';
  for (const day of report.worstDays.slice(0, 5)) {
    const item = document.createElement('li');
    item.textContent =
      `${prettyDay(day.dayKey)} — ${fmtDuration(day.distractingMs)} distracting · ` +
      `${fmtPercent(day.ratio)} productive of ${fmtDuration(day.totalMs)}`;
    worstDaysEl.appendChild(item);
  }
  worstDaysEmptyEl.hidden = report.worstDays.length > 0;

  // Weeks with data, most recent first; clicking one jumps the day view to
  // that week's Monday (which also re-points this report at that week).
  pastWeeksEl.textContent = '';
  const weeks = groupByWeek(allRecords).reverse(); // ascending → descending
  for (const week of weeks) {
    const item = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent =
      `Week of ${prettyDay(week.startKey)}: ${fmtPercent(week.score.ratio)}` +
      (week.score.totalMs > 0 ? ` · ${fmtDuration(week.score.productiveMs)} of ${fmtDuration(week.score.totalMs)}` : '');
    button.addEventListener('click', () => {
      currentDay = week.weekKey;
      render().catch(() => {});
    });
    item.appendChild(button);
    pastWeeksEl.appendChild(item);
  }
  pastWeeksEmptyEl.hidden = weeks.length > 0;
}

// --- Sessions list ---

// Fix a label from the log: identical semantics to the popup fix.
async function fixLabel(record, label) {
  try {
    await applyCorrection(record, label);
    pokeSyncSoon(); // Stage 4: upload the correction + relabeled sessions
    // Stage 6: scores recompute from records, so drop the records cache —
    // the render() below reloads them and the score updates immediately.
    recordsCache = null;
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

  // Stage 6: one cached flat list of every finished record feeds both the
  // selected day below and the weekly report (previous week, past weeks,
  // overall grade). Sessions belong to the day/week they STARTED in — the
  // same assignment the buckets already use.
  const allRecords = await loadAllRecords();
  const finished = allRecords
    .filter(
      (r) =>
        r &&
        typeof r.start === 'number' &&
        typeof r.end === 'number' &&
        localDayKey(r.start) === currentDay
    )
    .sort((a, b) => a.start - b.start);
  const stored = await chrome.storage.local.get('openSession');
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

  // Stage 6: redraw the weekly report for the selected day's week. Called
  // on every render (day navigation, label fixes, new sessions) so the
  // report, past-weeks list, and overall grade always match the records.
  await renderWeekReport(allRecords);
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

  // Stage 6: ANY day-bucket change can affect the weekly report (a fix
  // relabels past days retroactively; a new session lands in today's
  // bucket), so invalidate the records cache and redraw wholesale.
  const sessionsRelevant = keys.some(
    (key) => key.startsWith('sessions:') || key === 'openSession'
  );
  if (sessionsRelevant) recordsCache = null;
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
