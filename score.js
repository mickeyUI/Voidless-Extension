// score.js — Stage 6 score calculations (pure functions, no UI, no Chrome
// APIs, no storage access). This separation is deliberate (Stage 6 spec):
// the popup and daily log are thin display layers over these functions, and
// a future Android app can port the same rules file-by-file. Everything here
// is deterministic given its inputs — "now" is always a parameter, never a
// hidden Date.now() — which is what makes the sample-data tests exact.
//
// RULES IMPLEMENTED (settled in DECISIONS.md + Stage 6 answers):
//   * Weekly score = productive time / total active time. A week with zero
//     recorded time has ratio null (displayed as an empty state, never 0%).
//   * Weeks start on MONDAY in the device's local timezone. A session
//     belongs to the week/day it STARTED in (the same convention the day
//     buckets in tracker.js already use), even if it crosses midnight or
//     the Monday boundary.
//   * Only finished sessions are scored. The still-open session has no
//     label yet and is excluded by the callers (they pass finished records).
//   * 'ai-pending' records count at face value (their stored provisional
//     label is 'neutral'); when AI or a user fix later changes the label,
//     recomputing from the updated records updates the score — scores are
//     never cached, so label fixes take effect immediately.
//   * Weekly displays show a percentage only — no weekly letter grade.
//   * The overall grade (from ALL recorded time) uses the thresholds:
//     A ≥ 80%, B ≥ 65%, C ≥ 50%, D ≥ 35%, F below. The grade is computed
//     from the exact ratio, not the rounded display percentage, so 79.96%
//     displays as "80.0%" but still grades B.
//   * "Top distracting sources" groups distracting time by domain, except
//     YouTube sessions group by channel when the channel is known (the
//     same identity corrections use).
//   * "Worst days" = most distracting minutes in the week; ties break to
//     the lower productive ratio, then to the earlier date.
//
// A "record" here is the plain object stored in the sessions buckets:
//   { start, end (epoch ms), label, labelSrc, domain, channel?, topic? }
// Only start/end/label/domain/channel are read. Invalid or label-less
// records are treated defensively: unknown labels count as neutral (the
// same fallback the popup/log totals use), unusable timestamps are skipped.

const LABELS = new Set(['productive', 'neutral', 'distracting']);

// --- Local calendar helpers (duplicated from labeler.js on purpose) ----------
// score.js must stay dependency-free so the rules can be lifted elsewhere;
// the tiny date helpers are copied rather than imported.

const pad2 = (n) => String(n).padStart(2, '0');

// Format a Date's LOCAL calendar day as 'YYYY-MM-DD'.
function formatLocalDayKey(date) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

// 'YYYY-MM-DD' in local time for an epoch-ms timestamp, or null if invalid.
export function localDayKeyFromTimestamp(timestamp) {
  const date = new Date(timestamp);
  return Number.isNaN(date.getTime()) ? null : formatLocalDayKey(date);
}

// Parse a 'YYYY-MM-DD' day key into local parts, rejecting impossible dates
// (e.g. 2026-02-31, which the Date constructor would silently roll over).
function parseDayKey(dayKey) {
  if (typeof dayKey !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(dayKey)) return null;
  const [year, month, day] = dayKey.split('-').map(Number);
  const date = new Date(year, month - 1, day);
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) {
    return null;
  }
  return { year, month, day };
}

// True when `dayKey` is a real local calendar day in 'YYYY-MM-DD' form.
export function isValidDayKey(dayKey) {
  return parseDayKey(dayKey) !== null;
}

// The day key `deltaDays` after `dayKey` (may be negative), or null if the
// input is not a valid day key. Local constructor arithmetic handles month
// lengths, leap years and DST transitions.
export function addDaysToDayKey(dayKey, deltaDays) {
  const parts = parseDayKey(dayKey);
  if (!parts) return null;
  return formatLocalDayKey(new Date(parts.year, parts.month - 1, parts.day + deltaDays));
}

// Monday-start helper: JS getDay() is 0=Sunday..6=Saturday; converting with
// (day + 6) % 7 gives "days since Monday" (Monday = 0).
function mondayOf(date) {
  const daysSinceMonday = (date.getDay() + 6) % 7;
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() - daysSinceMonday);
}

// The week key (Monday's day key, local) containing a timestamp. This is the
// one place "which week does this moment belong to" is decided.
export function weekKeyForTimestamp(timestamp) {
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return null;
  return formatLocalDayKey(mondayOf(date));
}

// The week key containing a given day key.
export function weekKeyForDayKey(dayKey) {
  const parts = parseDayKey(dayKey);
  if (!parts) return null;
  return formatLocalDayKey(mondayOf(new Date(parts.year, parts.month - 1, parts.day)));
}

// The week key `deltaWeeks` after `weekKey` (may be negative).
export function shiftWeekKey(weekKey, deltaWeeks) {
  return addDaysToDayKey(weekKey, deltaWeeks * 7);
}

// All seven day keys (Monday..Sunday) of a week, oldest first.
export function weekDayKeys(weekKey) {
  if (!parseDayKey(weekKey)) return [];
  return Array.from({ length: 7 }, (_, i) => addDaysToDayKey(weekKey, i));
}

// { startKey, endKey } day keys bounding a week (for display "Mon – Sun").
export function weekRangeKeys(weekKey) {
  if (!parseDayKey(weekKey)) return { startKey: null, endKey: null };
  return { startKey: weekKey, endKey: addDaysToDayKey(weekKey, 6) };
}

// --- Record normalisation ----------------------------------------------------

// A record's effective label for scoring: the stored label when valid,
// otherwise neutral (covers pre-label legacy rows and pending records,
// whose stored label is already the provisional 'neutral').
function effectiveLabel(record) {
  return LABELS.has(record?.label) ? record.label : 'neutral';
}

// Active duration in ms; 0 for unusable timestamps (end before start, NaN).
function durationMs(record) {
  const start = Number(record?.start);
  const end = Number(record?.end);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return 0;
  return end - start;
}

// A record is scoreable when it has a usable start (week assignment needs
// it) — duration is handled by durationMs().
function isScoreable(record) {
  return !!record && Number.isFinite(Number(record.start)) && weekKeyForTimestamp(Number(record.start)) !== null;
}

// --- Grades ------------------------------------------------------------------

// Letter grade for an exact ratio (0..1), or null when there is no recorded
// time. Thresholds are DECISIONS.md: A ≥ 80, B ≥ 65, C ≥ 50, D ≥ 35, F below.
export function gradeForRatio(ratio) {
  if (typeof ratio !== 'number' || !Number.isFinite(ratio) || ratio < 0) return null;
  if (ratio >= 0.8) return 'A';
  if (ratio >= 0.65) return 'B';
  if (ratio >= 0.5) return 'C';
  if (ratio >= 0.35) return 'D';
  return 'F';
}

// --- Core scoring --------------------------------------------------------------

// Aggregate a record list into label totals + weekly-style score fields.
// `ratio` is null (not 0) when total active time is zero, so callers can
// show a real empty state instead of a misleading 0% / F.
export function scoreForRecords(records) {
  const totals = { productiveMs: 0, neutralMs: 0, distractingMs: 0, totalMs: 0 };
  for (const record of Array.isArray(records) ? records : []) {
    if (!isScoreable(record)) continue;
    const ms = durationMs(record);
    if (ms <= 0) continue;
    const label = effectiveLabel(record);
    if (label === 'productive') totals.productiveMs += ms;
    else if (label === 'distracting') totals.distractingMs += ms;
    else totals.neutralMs += ms;
    totals.totalMs += ms;
  }
  const ratio = totals.totalMs > 0 ? totals.productiveMs / totals.totalMs : null;
  return {
    ...totals,
    ratio,
    percent: ratio === null ? null : ratio * 100,
    grade: gradeForRatio(ratio),
  };
}

// Overall score from ALL recorded time (the log page's all-time grade).
export function overallScore(records) {
  return scoreForRecords(records);
}

// The week a session belongs to: week of its START (local, Monday-start).
function recordWeekKey(record) {
  return isScoreable(record) ? weekKeyForTimestamp(Number(record.start)) : null;
}

// Records belonging to one week (start-assignment rule).
export function recordsInWeek(records, weekKey) {
  if (!isValidDayKey(weekKey) || !Array.isArray(records)) return [];
  return records.filter((record) => recordWeekKey(record) === weekKey);
}

// Per-week scores for every week that has scoreable records, oldest first.
// Each entry: { weekKey, startKey, endKey, score } where score is a
// scoreForRecords() result. Weeks with no recorded time are absent — the
// UI shows its empty state for those instead of inventing a 0%.
export function groupByWeek(records) {
  const byWeek = new Map();
  for (const record of Array.isArray(records) ? records : []) {
    const weekKey = recordWeekKey(record);
    if (!weekKey) continue;
    if (!byWeek.has(weekKey)) byWeek.set(weekKey, []);
    byWeek.get(weekKey).push(record);
  }
  return [...byWeek.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)) // ISO keys sort chronologically
    .map(([weekKey, weekRecords]) => {
      const { startKey, endKey } = weekRangeKeys(weekKey);
      return { weekKey, startKey, endKey, score: scoreForRecords(weekRecords) };
    });
}

// --- Weekly report pieces ------------------------------------------------------

// YouTube detection, duplicated from labeler.js (dependency-free module).
function isYouTubeHost(host) {
  return host === 'youtube.com' || (typeof host === 'string' && host.endsWith('.youtube.com'));
}

// The distracting-source identity of a record: the domain, except YouTube
// sessions with a known channel group by that channel (never the whole
// youtube.com domain — the same rule corrections follow). `label` is the
// display string; `key` is the stable grouping key.
export function distractingSourceOf(record) {
  const domain = typeof record?.domain === 'string' && record.domain ? record.domain : '(unknown site)';
  const channel =
    typeof record?.channel === 'string' && record.channel ? record.channel : null;
  if (isYouTubeHost(record?.domain) && channel) {
    return { key: `channel:${channel}`, source: domain, channel, label: `YouTube · ${channel}` };
  }
  return { key: `domain:${domain}`, source: domain, channel: null, label: domain };
}

// Top distracting sources in a record list: distracting minutes descending
// (ties alphabetical by display label, for deterministic output). Returns
// every source found; callers slice the top N for display.
export function topDistractingSources(records) {
  const bySource = new Map();
  for (const record of Array.isArray(records) ? records : []) {
    if (!isScoreable(record) || effectiveLabel(record) !== 'distracting') continue;
    const ms = durationMs(record);
    if (ms <= 0) continue;
    const source = distractingSourceOf(record);
    const entry = bySource.get(source.key) || { ...source, distractingMs: 0, sessions: 0 };
    entry.distractingMs += ms;
    entry.sessions += 1;
    bySource.set(source.key, entry);
  }
  return [...bySource.values()].sort(
    (a, b) => b.distractingMs - a.distractingMs || a.label.localeCompare(b.label)
  );
}

// Worst days in a record list: most distracting minutes first; ties break
// to the lower productive ratio (a null ratio sorts last), then earliest
// date. Days are the START day of each session, matching bucket storage.
// Returns every day with distracting time; callers slice for display.
export function worstDays(records) {
  const byDay = new Map();
  for (const record of Array.isArray(records) ? records : []) {
    if (!isScoreable(record)) continue;
    const dayKey = localDayKeyFromTimestamp(Number(record.start));
    if (!dayKey) continue;
    if (!byDay.has(dayKey)) byDay.set(dayKey, []);
    byDay.get(dayKey).push(record);
  }
  const days = [];
  for (const [dayKey, dayRecords] of byDay.entries()) {
    const score = scoreForRecords(dayRecords);
    if (score.distractingMs <= 0) continue;
    days.push({ dayKey, ...score });
  }
  const ratioOf = (d) => (d.ratio === null ? Number.POSITIVE_INFINITY : d.ratio);
  return days.sort(
    (a, b) =>
      b.distractingMs - a.distractingMs ||
      ratioOf(a) - ratioOf(b) ||
      (a.dayKey < b.dayKey ? -1 : a.dayKey > b.dayKey ? 1 : 0)
  );
}

// The full weekly report for one week: its score, the change vs. the
// previous week (in percentage points, sign included via the number), top
// distracting sources, and worst days. `nowMs` decides "in progress":
// the week containing nowMs is still accumulating (tests pin it freely).
export function weeklyReport(records, weekKey, nowMs = Date.now()) {
  const validWeek = isValidDayKey(weekKey) ? weekKey : null;
  const weekRecords = recordsInWeek(records, validWeek);
  const previousWeekKey = validWeek ? shiftWeekKey(validWeek, -1) : null;
  const previousRecords = recordsInWeek(records, previousWeekKey);
  const score = scoreForRecords(weekRecords);
  const previousScore = scoreForRecords(previousRecords);

  // Percentage-point change; null when either week has no recorded time
  // (the UI says "no data to compare" rather than inventing a delta).
  const deltaPoints =
    score.ratio !== null && previousScore.ratio !== null
      ? (score.ratio - previousScore.ratio) * 100
      : null;

  const { startKey, endKey } = weekRangeKeys(validWeek);
  return {
    weekKey: validWeek,
    startKey,
    endKey,
    isCurrentWeek: validWeek !== null && validWeek === weekKeyForTimestamp(nowMs),
    score,
    previousWeekKey,
    previousScore,
    deltaPoints,
    topDistracting: topDistractingSources(weekRecords),
    worstDays: worstDays(weekRecords),
  };
}
