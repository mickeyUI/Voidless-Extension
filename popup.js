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

// --- DOM refs ---
const statusEl = document.getElementById('status');
const signInButton = document.getElementById('sign-in');
const todayTotalEl = document.getElementById('today-total');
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
  await renderTopics();
});

// --- Today's sessions + labels ---

// Apply a one-tap correction: labeler saves the override (per site, or per
// YouTube channel) and relabels matching stored sessions retroactively.
async function fixLabel(record, label) {
  try {
    await applyCorrection(record, label);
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
}

// The tracker appends sessions while the popup is open; refresh the list
// (coalesced, since storage writes can arrive in bursts).
let renderTimer = null;
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  const relevant = Object.keys(changes).some(
    (key) => key === 'openSession' || key.startsWith('sessions:')
  );
  if (!relevant || renderTimer) return;
  renderTimer = setTimeout(() => {
    renderTimer = null;
    renderSessions().catch(() => {});
  }, 150);
});

// --- Startup ---

renderTopics().catch(() => {});
renderSessions().catch(() => {});

// Backfill: records still waiting on the AI (finished signed-out, AI failed,
// or the worker slept mid-request) get judged now — signed-in only, capped
// inside labeler.js. Re-render afterwards if anything changed.
backfillPendingLabels()
  .then((result) => {
    if (result && result.labeled > 0) return renderSessions();
    return undefined;
  })
  .catch(() => {});
