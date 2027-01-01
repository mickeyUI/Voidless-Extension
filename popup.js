// popup.js — popup controller (Stage 1 sign-in + Stage 3 topics/labels).
//
// Sign-in still goes through the background worker (GET_SESSION/SIGN_IN) so
// closing the popup can't interrupt OAuth. Everything else — topics, today's
// choices, session labels — is read/written directly in chrome.storage.local
// via labeler.js, because Stage 3 is local-only (no syncing yet).
//
// SECURITY NOTE: session titles/domains come from web pages and are treated
// as hostile text. Every dynamic string below is inserted with textContent
// (never innerHTML), so a crafted page title cannot inject markup here.

import {
  LABEL_SET,
  addOneOffTopic,
  addStandingTopic,
  applyCorrection,
  backfillPendingLabels,
  deleteStandingTopic,
  loadTopicsState,
  localDayKey,
  removeOneOffTopic,
  setDailyTopicActive,
} from './labeler.js';
// Stage 4: sync status + attribution choice (storage-only helpers from
// sync.js; the actual uploading runs in the background worker).
import {
  SYNC_NOW_MESSAGE,
  SYNC_SOON_MESSAGE,
  chooseAttribution,
  loadSyncPanelState,
} from './sync.js';
// Stage 6: pure score math (score.js has no UI/storage code — see its
// header). The popup only loads this week's records and displays results.
import { scoreForRecords, weekDayKeys, weekKeyForTimestamp } from './score.js';
// Optional config overlay (settings.js): kicked off at startup below so AI
// backfill can use a configured Supabase project. Missing config.js is fine
// — defaults apply and every local feature still works (that missing-file
// crash was the "stuck on Loading…" bug).
import { loadLocalSettings } from './settings.js';

// --- DOM refs ---
const statusEl = document.getElementById('status');
const signInButton = document.getElementById('sign-in');
const todayTotalEl = document.getElementById('today-total');
// Stage 6: current-week percentage line (always visible, empty-state text
// when the week has no finished sessions yet).
const weekScoreEl = document.getElementById('week-score');
const todayTopicsEl = document.getElementById('today-topics');
const oneoffInputEl = document.getElementById('oneoff-input');
const oneoffAddButton = document.getElementById('oneoff-add');
const oneoffListEl = document.getElementById('oneoff-list');
const topicsListEl = document.getElementById('topics-list');
const topicNameEl = document.getElementById('topic-name');
const topicWordsEl = document.getElementById('topic-words');
const topicAddButton = document.getElementById('topic-add');
const sessionsListEl = document.getElementById('sessions-list');
const sessionsEmptyEl = document.getElementById('sessions-empty');
// Stage 4 refs: sync status line, attribution banner + its two choice
// buttons, and the Sync-now / Daily-log shortcuts.
const syncStatusEl = document.getElementById('sync-status');
const attributionBannerEl = document.getElementById('attribution-banner');
const attributionTextEl = document.getElementById('attribution-text');
const attachUntaggedButton = document.getElementById('attach-untagged');
const keepUntaggedLocalButton = document.getElementById('keep-untagged-local');
const syncNowButton = document.getElementById('sync-now');
const openLogButton = document.getElementById('open-log');

// Compact button captions for the three labels (full words in `title`).
const LABEL_BUTTON_TEXT = { productive: 'Prod', neutral: 'Neut', distracting: 'Distr' };

// --- Small formatting helpers ---

function truncate(text, maxChars) {
  const s = String(text || '');
  return s.length > maxChars ? s.slice(0, maxChars - 1) + '…' : s;
}

// 95_000 -> "2m", 5_400_000 -> "1h 30m", 3_600_000 -> "1h".
function fmtDuration(ms) {
  const minutes = Math.round(Math.max(0, ms) / 60_000);
  if (minutes < 1) return '<1m';
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours}h ${rest}m` : `${hours}h`;
}

// Stage 6: one-decimal percentage for display, e.g. 62.5%. Grades (where
// shown, on the log page) always come from the exact ratio in score.js,
// never from this rounded string — see gradeForRatio there.
function fmtPercent(ratio) {
  return ratio === null || ratio === undefined ? '—' : `${(ratio * 100).toFixed(1)}%`;
}

// --- Stage 4: sync status, attribution banner, shortcuts ---
// All uploading happens in the background worker (sync.js). The popup only
// (a) displays state read from local storage, (b) records the user's
// attribution choice, and (c) pokes the worker with messages. Opening the
// popup and coming back online are both sync triggers (see Startup below).

// Ask the worker to sync in ~30 s (coalesced). Used after quick local edits
// (label fixes, topic toggles) so a burst of edits becomes one upload run.
function pokeSyncSoon() {
  chrome.runtime.sendMessage({ type: SYNC_SOON_MESSAGE }).catch(() => {});
}

// Ask the worker to sync right now and wait for its summary (used on open,
// on Sync-now, and after choosing attribution so the UI can refresh).
async function syncNow() {
  try {
    return await chrome.runtime.sendMessage({ type: SYNC_NOW_MESSAGE });
  } catch {
    return null; // worker busy/asleep — periodic alarm is the backstop
  }
}

// Clock time for status stamps: "14:05".
function fmtTime(timestamp) {
  if (!timestamp) return '';
  return new Date(timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

// Render the sync line + (when needed) the attribution banner from storage.
async function renderSync() {
  const panel = await loadSyncPanelState();

  if (!panel.email) {
    syncStatusEl.textContent =
      'Sign in to sync sessions, topics and label fixes across browsers (tracking keeps working offline meanwhile).';
    attributionBannerEl.hidden = true;
    syncNowButton.disabled = true;
    return;
  }
  syncNowButton.disabled = false;

  // Multi-account banner: untagged records upload NOTHING until the user
  // picks one of the two options (sync.js enforces the same gate).
  attributionBannerEl.hidden = !panel.needsDecision;
  if (panel.needsDecision) {
    attributionTextEl.textContent =
      `More than one Google account has used Voidless in this browser. ` +
      `${panel.untaggedCount} untagged session(s) were recorded signed-out, ` +
      `so it is not clear whose they are. Nothing untagged uploads until you choose:`;
    attachUntaggedButton.textContent = `Attach all untagged to ${panel.email}`;
  }

  const state = panel.syncState || {};
  if (state.lastError) {
    syncStatusEl.textContent =
      `Sync problem: ${state.lastError}` +
      `${state.nextRetryAt ? ` — retrying after ${fmtTime(state.nextRetryAt)}` : ''}` +
      ` · ${panel.pendingCount} waiting`;
  } else if (state.lastSuccessAt) {
    syncStatusEl.textContent =
      `Last synced ${fmtTime(state.lastSuccessAt)}` +
      (panel.pendingCount ? ` · ${panel.pendingCount} waiting to sync` : '');
  } else {
    syncStatusEl.textContent = panel.pendingCount
      ? `${panel.pendingCount} session(s) waiting to sync.`
      : 'Not synced yet — sync runs automatically in the background.';
  }
}

// Banner choice 1: attach every untagged record to the signed-in account
// (stamped locally by chooseAttribution), then sync immediately.
attachUntaggedButton.addEventListener('click', async () => {
  await chooseAttribution('attach').catch(() => {});
  await syncNow();
  await renderSync().catch(() => {});
});

// Banner choice 2: keep untagged records on this device only (they stay
// local until the account set changes and the user is asked again).
keepUntaggedLocalButton.addEventListener('click', async () => {
  await chooseAttribution('local').catch(() => {});
  await renderSync().catch(() => {});
});

// Manual trigger: run a sync now and refresh the status line afterwards.
syncNowButton.addEventListener('click', async () => {
  syncNowButton.disabled = true;
  await syncNow();
  syncNowButton.disabled = false;
  await renderSync().catch(() => {});
});

// Open the Stage 4 daily-log page (full tab; reads local storage directly,
// so it works offline and signed out too).
openLogButton.addEventListener('click', () => {
  chrome.tabs.create({ url: chrome.runtime.getURL('log.html') });
});

// Browser back online while the popup is open → sync immediately.
window.addEventListener('online', () => {
  syncNow().then(() => renderSync().catch(() => {}));
});

// --- Sign-in (Stage 1, unchanged behavior) ---

function renderAuth({ email, error }) {
  if (email) {
    statusEl.textContent = `Signed in as ${email}`;
    signInButton.hidden = true;
  } else {
    statusEl.textContent = error || 'Sign in to get started.';
    signInButton.hidden = false;
    signInButton.disabled = false;
    signInButton.textContent = 'Sign in with Google';
  }
}

chrome.runtime
  .sendMessage({ type: 'GET_SESSION' })
  .then(renderAuth, (error) => renderAuth({ email: null, error: error.message }));

signInButton.addEventListener('click', () => {
  signInButton.disabled = true;
  signInButton.textContent = 'Signing in…';
  chrome.runtime
    .sendMessage({ type: 'SIGN_IN' })
    .then(renderAuth, (error) => renderAuth({ email: null, error: error.message }));
});

// --- Topics UI (standing library + today's choices + one-offs) ---

// Rebuild the topics sections from storage. Called after every mutation and
// once on open. (Storage changes by the tracker don't touch topics, so no
// live listener is needed here.)
async function renderTopics() {
  const { topics, topicDays } = await loadTopicsState();
  const todayKey = localDayKey(Date.now());
  const today = topicDays[todayKey] || { ids: [], oneOffs: [] };
  const activeIds = new Set(Array.isArray(today.ids) ? today.ids : []);

  // Today's standing-topic checkboxes.
  todayTopicsEl.textContent = '';
  if (topics.length === 0) {
    const hint = document.createElement('p');
    hint.className = 'muted';
    hint.textContent = 'No standing topics yet — add one below.';
    todayTopicsEl.appendChild(hint);
  }
  for (const topic of topics) {
    const label = document.createElement('label');
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.checked = activeIds.has(topic.id);
    checkbox.addEventListener('change', async () => {
      await setDailyTopicActive(todayKey, topic.id, checkbox.checked).catch(() => {});
      pokeSyncSoon(); // Stage 4: today's choice mirrors to topics.is_active
      await renderTopics();
    });
    const text = document.createElement('span');
    text.textContent = topic.name;
    label.append(checkbox, text);
    todayTopicsEl.appendChild(label);
  }

  // One-off chips for today (words only; they expire after today).
  oneoffListEl.textContent = '';
  for (const entry of today.oneOffs || []) {
    const chip = document.createElement('span');
    chip.className = 'chip';
    const text = document.createElement('span');
    text.textContent = (entry.words || []).join(', ');
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'mini';
    remove.textContent = '×';
    remove.title = 'Remove one-off topic';
    remove.addEventListener('click', async () => {
      await removeOneOffTopic(todayKey, entry.id).catch(() => {});
      await renderTopics();
    });
    chip.append(text, remove);
    oneoffListEl.appendChild(chip);
  }

  // Standing library rows with delete buttons.
  topicsListEl.textContent = '';
  for (const topic of topics) {
    const row = document.createElement('li');
    row.className = 'topic-row';

    const name = document.createElement('span');
    name.textContent = topic.name;

    const words = document.createElement('span');
    words.className = 'topic-words';
    words.textContent = (topic.words || []).join(', ');

    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'mini';
    remove.textContent = '×';
    remove.title = 'Delete topic';
    remove.addEventListener('click', async () => {
      await deleteStandingTopic(topic.id).catch(() => {});
      pokeSyncSoon(); // Stage 4: sync archives the deleted topic remotely
      await renderTopics();
    });

    row.append(name, words, remove);
    topicsListEl.appendChild(row);
  }
}

oneoffAddButton.addEventListener('click', async () => {
  const entry = await addOneOffTopic(oneoffInputEl.value).catch(() => null);
  if (!entry) {
    statusEl.textContent = 'Type at least one word for a one-off topic.';
    return;
  }
  oneoffInputEl.value = '';
  await renderTopics();
});

topicAddButton.addEventListener('click', async () => {
  const topic = await addStandingTopic(topicNameEl.value, topicWordsEl.value).catch(() => null);
  if (!topic) {
    statusEl.textContent = 'A topic needs at least one search word.';
    return;
  }
  topicNameEl.value = '';
  topicWordsEl.value = '';
  pokeSyncSoon(); // Stage 4: new standing topic uploads (words included once migrated)
  await renderTopics();
});

// --- Today's sessions + labels ---

// Apply a one-tap correction: labeler saves the override (per site, or per
// YouTube channel) and relabels matching stored sessions retroactively.
async function fixLabel(record, label) {
  try {
    await applyCorrection(record, label);
    // Stage 4: the correction + relabeled sessions upload shortly (dirty
    // tracking in sync.js spots the changed labels automatically).
    pokeSyncSoon();
  } catch (error) {
    statusEl.textContent = `Could not save label: ${error.message}`;
  }
  await renderSessions();
}

// One session row: title line, then duration + source tag + 3 label buttons.
// The current label's button is highlighted; tapping another one fixes it.
function buildSessionRow(record) {
  const row = document.createElement('li');
  row.className = 'session-row';

  const title = document.createElement('div');
  title.className = 'session-title';
  title.textContent = `${record.domain} · ${truncate(record.title || record.url, 46)}`;
  title.title = record.title || record.url;

  const meta = document.createElement('div');
  meta.className = 'session-meta';

  const duration = document.createElement('span');
  duration.textContent = fmtDuration(record.end - record.start);
  meta.appendChild(duration);

  // Where the label came from — handy while testing each pipeline stage.
  // 'ai-pending' means "neutral for now, AI hasn't judged it yet".
  const sourceTag = document.createElement('span');
  sourceTag.className = 'src-tag';
  sourceTag.textContent = record.labelSrc === 'ai-pending' ? 'pending' : record.labelSrc || 'neutral';
  meta.appendChild(sourceTag);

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

// Stage 6: render THIS week's percentage (no weekly letter grade — that
// decision is Stage 6 spec; the overall grade lives on the log page).
// Reads only this week's day buckets (Monday..today), so it stays light.
// Scores are recomputed from the stored records on every render — there is
// no cached score to invalidate, so label fixes and AI upgrades (which
// patch the records) are reflected immediately. 'ai-pending' records count
// at their provisional neutral value until their label changes.
async function renderWeekScore() {
  const now = Date.now();
  const weekKey = weekKeyForTimestamp(now);
  const todayKey = localDayKey(now);
  // Bucket keys for Monday..today of the current week (future days of this
  // week cannot have buckets yet, and reading them would be wasted work).
  const dayKeys = weekDayKeys(weekKey).filter((key) => key <= todayKey);
  const bucketKeys = dayKeys.map((key) => `sessions:${key}`);
  const stored = await chrome.storage.local.get(bucketKeys);
  const records = bucketKeys.flatMap((key) => (Array.isArray(stored[key]) ? stored[key] : []));

  const score = scoreForRecords(records);
  if (score.totalMs <= 0) {
    // Clear empty state: the week exists, it just has no finished time yet.
    weekScoreEl.textContent =
      'This week (in progress): no finished sessions yet — your percentage appears here once a session ends.';
    return;
  }
  weekScoreEl.textContent =
    `This week (in progress): ${fmtPercent(score.ratio)} · ` +
    `${fmtDuration(score.productiveMs)} productive of ${fmtDuration(score.totalMs)} active`;
}

// Read today's finished bucket (+ the still-open session, shown read-only)
// and render rows + the totals line. Latest first, capped for display.
async function renderSessions() {
  const todayKey = localDayKey(Date.now());
  // Bucket key scheme is shared with tracker.js/labeler.js (sessions:DATE).
  const stored = await chrome.storage.local.get([`sessions:${todayKey}`, 'openSession']);
  const finished = Array.isArray(stored[`sessions:${todayKey}`])
    ? stored[`sessions:${todayKey}`]
    : [];
  const open = stored.openSession && typeof stored.openSession === 'object' ? stored.openSession : null;

  // Totals for today (finished sessions only; the open one isn't labeled yet).
  const totals = { productive: 0, neutral: 0, distracting: 0 };
  for (const record of finished) {
    const key = LABEL_SET.includes(record.label) ? record.label : 'neutral';
    totals[key] += Math.max(0, record.end - record.start);
  }
  todayTotalEl.hidden = finished.length === 0;
  if (finished.length > 0) {
    todayTotalEl.textContent =
      `Today: ${fmtDuration(totals.productive)} productive · ` +
      `${fmtDuration(totals.neutral)} neutral · ${fmtDuration(totals.distracting)} distracting`;
  }

  sessionsListEl.textContent = '';

  // The still-recording session first, without label buttons.
  if (open && open.url && open.start) {
    const row = document.createElement('li');
    row.className = 'session-row';
    const title = document.createElement('div');
    title.className = 'session-title';
    title.textContent = `● ${open.domain} · ${truncate(open.title || open.url, 42)}`;
    const meta = document.createElement('div');
    meta.className = 'session-meta';
    meta.textContent = `${fmtDuration(Date.now() - open.start)} so far — label decided when it ends`;
    row.append(title, meta);
    sessionsListEl.appendChild(row);
  }

  const newestFirst = [...finished].sort((a, b) => b.start - a.start).slice(0, 30);
  for (const record of newestFirst) {
    sessionsListEl.appendChild(buildSessionRow(record));
  }

  sessionsEmptyEl.hidden = finished.length > 0 || !!open;

  // Stage 6: refresh the current-week percentage alongside today's list.
  // Every path that re-renders sessions (label fixes, tracker appends,
  // backfill upgrades) funnels through here, so the score can never go
  // stale relative to the records on screen.
  await renderWeekScore().catch(() => {});
}

// The tracker appends sessions while the popup is open; refresh the list
// (coalesced, since storage writes can arrive in bursts). Stage 4: sync
// state changes (a background run finishing, a new account appearing) also
// refresh the sync section, on its own coalescing timer.
let renderTimer = null;
let syncRenderTimer = null;
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  const keys = Object.keys(changes);

  const sessionsRelevant = keys.some(
    (key) => key === 'openSession' || key.startsWith('sessions:')
  );
  if (sessionsRelevant && !renderTimer) {
    renderTimer = setTimeout(() => {
      renderTimer = null;
      renderSessions().catch(() => {});
    }, 150);
  }

  const syncRelevant = keys.some((key) =>
    ['syncState', 'knownAccounts', 'attributionDecision', 'supabaseSession'].includes(key)
  );
  if (syncRelevant && !syncRenderTimer) {
    syncRenderTimer = setTimeout(() => {
      syncRenderTimer = null;
      renderSync().catch(() => {});
    }, 150);
  }
});

// --- Startup ---

renderTopics().catch(() => {});
renderSessions().catch(() => {});
renderSync().catch(() => {});

// Overlay config.js if it exists (cached promise; labeler.js also awaits it
// before any AI call). Fire-and-forget here: local rendering above must
// never wait on — or be blocked by — an optional config file.
loadLocalSettings().catch(() => {});

// Stage 4 trigger: opening the popup syncs now (signed-out is a no-op in
// the worker). Refresh the status line when the run finishes.
syncNow().then(() => renderSync().catch(() => {}));

// Backfill: records still waiting on the AI (finished signed-out, AI failed,
// or the worker slept mid-request) get judged now — signed-in only, capped
// inside labeler.js. Re-render afterwards if anything changed, and sync
// again so freshly upgraded labels upload too (sync.js folds a second
// request into the running one if needed — nothing is lost).
backfillPendingLabels()
  .then(async (result) => {
    if (result && result.labeled > 0) {
      await renderSessions();
      await syncNow();
      await renderSync();
    }
  })
  .catch(() => {});
