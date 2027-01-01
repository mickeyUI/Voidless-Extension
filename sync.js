// sync.js — Stage 4 sync engine (imported by background.js; the popup and
// daily-log page import only the storage helpers at the bottom).
//
// DESIGN (offline-first):
//   * Local chrome.storage.local is the source of truth. Sync only ever
//     reads it and uploads; it never blocks tracking (signed-out and
//     offline use keep working exactly like Stage 2/3).
//   * Uploads go straight to Supabase PostgREST with plain fetch — no
//     @supabase/supabase-js dependency, no bundler (same rule as Stage 1).
//   * EXACTLY-ONCE: every local session record carries a stable UUID `id`
//     (assigned by tracker.js at finish time; legacy records get one here
//     and it is persisted BEFORE uploading). Uploads are PostgREST upserts
//     on that primary key (`on_conflict=id`). If a request times out after
//     the server stored the row, the retry re-sends the same id and the
//     server updates that one row instead of inserting a duplicate.
//   * Dirty tracking: after a successful upload a record is stamped in
//     local storage with syncedAt / syncedLabel / syncedTopic / syncedFor.
//     A record is (re-)uploaded only when those stamps don't match its
//     current label/topic/account — so a retroactive label fix re-syncs,
//     while untouched records cost zero network calls.
//   * PRIVACY: sessions upload `source` = the page DOMAIN (extension rows)
//     — the schema reserves that column for Android's app name later. The
//     full URL is NEVER uploaded. `ai-pending` records are not uploaded at
//     all: their label is provisional and will change, so uploading would
//     just create a wrong row that needs correcting later.
//   * ATTRIBUTION: each record is stamped with `account` (email) when it
//     finishes, or null when signed out. A record uploads ONLY to its own
//     account. Untagged records may attach to the signed-in account when
//     at most one account has ever used this browser; with several known
//     accounts the sync waits for the user's explicit choice in the popup
//     (see chooseAttribution below) — nothing uploads until they choose.
//
// TRIGGERS (all event-driven, no polling timers):
//   * ~30 s after a session finishes (tracker.js calls scheduleSyncSoon)
//   * popup/log page opens, or the browser comes back online
//   * after sign-in (background.js calls triggerSyncNow)
//   * a periodic alarm every 30 minutes as a backstop
//   * on failure, a retry alarm with exponential backoff 1→2→5→15→60 min
//     (an 'online' event or manual Sync-now overrides the wait)
//
// SCHEMA GRACEFULNESS: the Stage 4 migration adds `words`/`archived` to
// topics and `end_reason`/`label_src`/`channel` to sessions, plus a unique
// index on label_overrides. Until the user applies it (`db push --remote`),
// PostgREST rejects those columns; sync detects that specific error and
// transparently retries with the original core columns, so sync already
// works before the migration — and automatically starts sending the extra
// columns once the migration lands, with no code change.

// Settings are read LIVE from settings.js (see its header): config.js is an
// optional, gitignored override that may not exist in a fresh clone, and
// statically importing it used to abort this whole module graph. The loader
// is awaited in supabaseRequest()/refreshAccessToken() before any URL is
// built; with no config at all, sync simply reports "not configured".
import { loadLocalSettings, settings } from './settings.js';

// Label/context helpers shared with the popup engine.
//   LABEL_SET       — the three valid labels (validates rows before upload)
//   canonicalHost   — www./m. normalisation for override match values
//   loadTopicsState — standing topics + per-day active choices
//   localDayKey     — 'YYYY-MM-DD' for "today" (is_active mirrors today only)
import { LABEL_SET, canonicalHost, loadTopicsState, localDayKey } from './labeler.js';

// --- Storage keys (shared scheme, see tracker.js/labeler.js) ----------------
const SESSION_KEY = 'supabaseSession'; // Stage 1 auth, owned by background.js
const DAY_BUCKET_PREFIX = 'sessions:';
const OVERRIDES_KEY = 'labelOverrides';
const KNOWN_ACCOUNTS_KEY = 'knownAccounts'; // every email that ever signed in here
const ATTRIBUTION_KEY = 'attributionDecision'; // user's attach/local-only choice
const SYNC_STATE_KEY = 'syncState'; // last run info, failures, synced topic ids

// --- Alarm names / cadence ---------------------------------------------------
const SYNC_SOON_ALARM = 'voidless-sync-soon'; // one-shot, ~30 s after a finish
const SYNC_RETRY_ALARM = 'voidless-sync-retry'; // one-shot, backoff retries
const SYNC_PERIODIC_ALARM = 'voidless-sync-periodic'; // 30-minute backstop
const SOON_DELAY_MINUTES = 0.5; // Chrome alarms accept fractional minutes (<30s clamped)
const PERIODIC_MINUTES = 30;
const BACKOFF_MINUTES = [1, 2, 5, 15, 60]; // then stays at 60 until success/online
const UPLOAD_CHUNK = 100; // rows per PostgREST request (keeps payloads modest)

// Message types for popup/log pages (exported so both sides share literals).
export const SYNC_NOW_MESSAGE = 'VOIDLESS_SYNC_NOW';
export const SYNC_SOON_MESSAGE = 'VOIDLESS_SYNC_SOON';

// --- Small helpers -----------------------------------------------------------

// Same UUID scheme as tracker.js (records created before Stage 4 have no id;
// sync assigns one and persists it before the first upload — see prepare).
function newRecordId() {
  return globalThis.crypto?.randomUUID
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

// The decision key: a choice is only valid for the exact set of accounts it
// was made under. If a third account ever signs in, the key changes and the
// user is asked again (once per account-set change, per spec).
export function accountsKey(accounts) {
  return [...new Set(accounts || [])].sort().join('|');
}

// The stored choice for THIS account under the current account set, or null
// when the user has not been asked (or has not answered) yet.
function decisionMode(decision, accounts, email) {
  if (!decision || decision.key !== accountsKey(accounts) || decision.email !== email) {
    return null;
  }
  return decision.mode === 'attach' || decision.mode === 'local' ? decision.mode : null;
}

// All day-bucket keys in a storage snapshot, oldest day first.
function bucketKeysOf(all) {
  return Object.keys(all)
    .filter((key) => key.startsWith(DAY_BUCKET_PREFIX) && Array.isArray(all[key]))
    .sort();
}

// Persist the buckets whose records sync mutated (preparatory id/account
// stamps, or post-upload synced* stamps).
async function persistBuckets(all, keys) {
  for (const key of keys) {
    await chrome.storage.local.set({ [key]: all[key] });
  }
}

// --- Sync state (status shown in the popup / daily log) ---------------------

async function loadSyncState() {
  const stored = await chrome.storage.local.get(SYNC_STATE_KEY);
  const state = stored[SYNC_STATE_KEY];
  return state && typeof state === 'object' ? state : {};
}

// Merge a patch into the stored sync state (other writers keep their keys).
async function saveSyncState(patch) {
  const current = await loadSyncState();
  await chrome.storage.local.set({ [SYNC_STATE_KEY]: { ...current, ...patch } });
}

// Remember an email forever (even after sign-out) — multi-account detection
// depends on this list never shrinking.
async function rememberAccount(email) {
  if (!email) return;
  const stored = await chrome.storage.local.get(KNOWN_ACCOUNTS_KEY);
  const known = Array.isArray(stored[KNOWN_ACCOUNTS_KEY]) ? stored[KNOWN_ACCOUNTS_KEY] : [];
  if (!known.includes(email)) {
    await chrome.storage.local.set({ [KNOWN_ACCOUNTS_KEY]: [...known, email] });
  }
}

// --- Auth token handling -----------------------------------------------------
// The stored Stage 1 session holds a short-lived access token (~1 h). Before
// any REST call we refresh it when it is about to expire; if the server still
// answers 401 (token revoked/rotated), we refresh once and retry the request
// exactly once. Both paths are covered by the mock tests.

async function readStoredSession() {
  const stored = await chrome.storage.local.get(SESSION_KEY);
  const session = stored[SESSION_KEY];
  return session && session.accessToken ? session : null;
}

// POST a refresh-token grant. Supabase rotates refresh tokens, so the new
// pair is written back preserving email/userId. HTTP errors get a `.status`
// so callers can tell "token is dead" (4xx) from "network hiccup" (no status).
async function refreshAccessToken(session) {
  await loadLocalSettings(); // cached after first call; no-op with defaults
  const response = await fetch(`${settings.SUPABASE_URL}/auth/v1/token?grant_type=refresh_token`, {
    method: 'POST',
    headers: { apikey: settings.SUPABASE_ANON_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ refresh_token: session.refreshToken }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data.error_description || data.error || 'Token refresh failed');
    error.status = response.status;
    throw error;
  }
  const updated = {
    ...session,
    accessToken: data.access_token,
    refreshToken: data.refresh_token || session.refreshToken,
    expiresAt: Date.now() + Number(data.expires_in || 3600) * 1000,
  };
  await chrome.storage.local.set({ [SESSION_KEY]: updated });
  return updated.accessToken;
}

// A currently valid access token, or null when signed out / refresh failed.
// `force` skips the expiry check (used after a 401). A dead refresh token
// (HTTP 4xx) clears the stored session like Stage 1 does; transient network
// or 5xx failures keep it so a later retry can succeed.
async function validAccessToken({ force = false } = {}) {
  const session = await readStoredSession();
  if (!session) return null;
  if (!force && session.expiresAt > Date.now() + 60_000) return session.accessToken;
  if (!session.refreshToken) return null;
  try {
    return await refreshAccessToken(session);
  } catch (error) {
    if (error.status >= 400 && error.status < 500) {
      await chrome.storage.local.remove(SESSION_KEY);
    }
    return null;
  }
}

// One Supabase REST call with the anon key + user token attached. On a 401
// the token is refreshed and the SAME request retried once — the request is
// idempotent by construction (upserts), so retrying is always safe.
async function supabaseRequest(basePath, path, { method = 'GET', body, prefer } = {}) {
  await loadLocalSettings(); // overlay config.js once, before building URLs
  const doFetch = async (token) => {
    const headers = {
      apikey: settings.SUPABASE_ANON_KEY,
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    };
    if (prefer) headers.Prefer = prefer;
    const response = await fetch(`${settings.SUPABASE_URL}${basePath}${path}`, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
    });
    // 201/204 upserts with Prefer: return=minimal have an empty body.
    const data = await response.json().catch(() => null);
    if (!response.ok) {
      const error = new Error(
        data?.message || data?.error_description || data?.error || `Request failed (${response.status})`
      );
      error.status = response.status;
      error.code = data?.code || null;
      throw error;
    }
    return data;
  };

  let token = await validAccessToken();
  if (!token) throw new Error('Not signed in (or session expired).');
  try {
    return await doFetch(token);
  } catch (error) {
    if (error.status !== 401) throw error;
    token = await validAccessToken({ force: true });
    if (!token) throw error;
    return doFetch(token); // single retry with the fresh token
  }
}

// The signed-in user's id (needed as user_id on every row). Stage 1 sign-in
// now stores it, but older stored sessions may lack it — fetch it once from
// /auth/v1/user and persist it on the session.
async function resolveUserId() {
  const session = await readStoredSession();
  if (session?.userId) return session.userId;
  const user = await supabaseRequest('/auth/v1', '/user');
  if (!user?.id) throw new Error('Could not determine the signed-in user id.');
  const fresh = await readStoredSession();
  if (fresh) await chrome.storage.local.set({ [SESSION_KEY]: { ...fresh, userId: user.id } });
  return user.id;
}

// --- PostgREST helpers -------------------------------------------------------

// Bulk upsert with merge-duplicates (insert or update on the conflict key).
async function upsertRows(table, rows, onConflict) {
  if (!rows.length) return;
  const query = onConflict ? `?on_conflict=${onConflict}` : '';
  await supabaseRequest('/rest/v1', `/${table}${query}`, {
    method: 'POST',
    body: rows,
    prefer: 'resolution=merge-duplicates,return=minimal',
  });
}

// Slice rows into sequential chunks (awaited one at a time so a failure
// stops the run cleanly and already-uploaded chunks stay marked synced).
async function upsertInChunks(table, rows, onConflict, onChunkDone) {
  for (let i = 0; i < rows.length; i += UPLOAD_CHUNK) {
    const chunk = rows.slice(i, i + UPLOAD_CHUNK);
    await upsertRows(table, chunk, onConflict);
    if (onChunkDone) await onChunkDone(chunk);
  }
}

// True when PostgREST rejected a column that only exists after the Stage 4
// migration ("Could not find the 'words' column...", code PGRST204).
function isMissingColumnError(error) {
  return (
    error?.status === 400 &&
    (error.code === 'PGRST204' || /column/i.test(error.message || ''))
  );
}

// True when the label_overrides unique index does not exist yet, so Postgres
// cannot honour ON CONFLICT (pre-migration fallback path).
function isMissingUniqueError(error) {
  return /no unique or exclusion constraint|ON CONFLICT/i.test(error?.message || '');
}

// --- Sessions ----------------------------------------------------------------
// Row shape (note `source` = domain, per the approved schema reading; the
// URL is never sent). Extended columns exist only after the Stage 4
// migration — until then the same upload falls back to the core columns.

function sessionRow(record, userId, extended) {
  const row = {
    id: record.id,
    user_id: userId,
    device: 'extension',
    source: record.domain || '',
    title: record.title || '',
    label: record.label,
    topic: record.topic || null,
    start_time: new Date(record.start).toISOString(),
    end_time: new Date(record.end).toISOString(),
  };
  if (extended) {
    row.end_reason = record.reason || null;
    row.label_src = record.labelSrc || null;
    row.channel = record.channel || null;
  }
  return row;
}

// A record needs uploading when it has never synced, or its label/topic
// changed since, or it last synced under a different user id.
function isDirty(record, userId) {
  return !(
    record.syncedAt &&
    record.syncedLabel === record.label &&
    (record.syncedTopic || null) === (record.topic || null) &&
    record.syncedFor === userId
  );
}

// Walk every day bucket once: assign missing ids, stamp attachable untagged
// records with the current account, and collect this account's dirty,
// final-label records. Preparatory stamps are persisted BEFORE any network
// call, so a crash mid-upload still retries with the same ids (exactly-once).
async function prepareSessions(currentEmail, userId, untaggedAttachable) {
  const all = await chrome.storage.local.get(null);
  const dirty = [];
  const changedBuckets = new Set();
  const counts = { pendingAi: 0, otherAccount: 0, blockedUntagged: 0 };

  for (const bucketKey of bucketKeysOf(all)) {
    for (const record of all[bucketKey]) {
      // Resolve ownership: stamped records keep their account forever;
      // untagged ones belong to the current account only when attaching is
      // allowed (single known account, or the user chose "attach").
      let owner = record.account || null;
      if (!owner) {
        if (!untaggedAttachable) {
          counts.blockedUntagged += 1;
          continue;
        }
        owner = currentEmail;
        record.account = currentEmail;
        changedBuckets.add(bucketKey);
      }
      if (owner !== currentEmail) {
        counts.otherAccount += 1;
        continue;
      }
      if (!record.id) {
        record.id = newRecordId();
        changedBuckets.add(bucketKey);
      }
      if (record.labelSrc === 'ai-pending') {
        counts.pendingAi += 1; // provisional label — upload only once final
        continue;
      }
      if (!LABEL_SET.includes(record.label)) continue; // corrupt record: skip
      if (isDirty(record, userId)) dirty.push({ bucketKey, record });
    }
  }

  if (changedBuckets.size > 0) await persistBuckets(all, changedBuckets);
  return { all, dirty, counts };
}

// Upload dirty sessions in chunks; after each successful chunk, stamp the
// local records as synced and persist. If the Stage 4 migration has not
// been applied yet, the extended columns are dropped and the chunk retried.
async function uploadSessions(prepared, userId) {
  const { all, dirty } = prepared;
  let extended = true;
  let uploaded = 0;

  for (let i = 0; i < dirty.length; i += UPLOAD_CHUNK) {
    const chunk = dirty.slice(i, i + UPLOAD_CHUNK);
    const toRows = (withExtended) => chunk.map((item) => sessionRow(item.record, userId, withExtended));
    try {
      await upsertRows('sessions', toRows(extended), 'id');
    } catch (error) {
      if (extended && isMissingColumnError(error)) {
        extended = false; // migration not applied yet — core columns only
        await upsertRows('sessions', toRows(false), 'id');
      } else {
        throw error;
      }
    }
    // Server accepted these rows: mark them clean locally. (If we crash
    // before this write, the next run re-upserts the same ids — harmless.)
    const touched = new Set();
    for (const item of chunk) {
      item.record.syncedAt = Date.now();
      item.record.syncedLabel = item.record.label;
      item.record.syncedTopic = item.record.topic || null;
      item.record.syncedFor = userId;
      touched.add(item.bucketKey);
      uploaded += 1;
    }
    await persistBuckets(all, touched);
  }
  return uploaded;
}

// --- Topics ------------------------------------------------------------------
// Standing topics only (one-offs are daily and local-only by decision).
// Remote `is_active` mirrors ONLY today's choices; `words`/`archived` need
// the Stage 4 migration (core-column fallback until then). Deletions are
// detected by diffing against the ids this browser last synced, so a topic
// created on another device is never archived by mistake.

async function syncTopics(userId) {
  const { topics, topicDays } = await loadTopicsState();
  const todayIds = new Set((topicDays[localDayKey(Date.now())] || {}).ids || []);
  const state = await loadSyncState();
  const previouslySynced = new Set(Array.isArray(state.topicIds) ? state.topicIds : []);
  const currentIds = new Set(topics.map((t) => t.id));

  let extended = true;
  const toRows = (list, withExtended) =>
    list.map((topic) => {
      const row = {
        id: topic.id,
        user_id: userId,
        name: topic.name,
        is_active: todayIds.has(topic.id),
      };
      if (withExtended) {
        row.words = topic.words || [];
        row.archived = false;
      }
      return row;
    });

  try {
    await upsertInChunks('topics', toRows(topics, true), 'id');
  } catch (error) {
    if (!isMissingColumnError(error)) throw error;
    extended = false;
    await upsertInChunks('topics', toRows(topics, false), 'id');
  }

  // Topics that used to be here but were deleted locally since: archive
  // them remotely (or delete the row when the archived column is missing).
  const deletedIds = [...previouslySynced].filter((id) => !currentIds.has(id));
  for (const id of deletedIds) {
    if (extended) {
      try {
        await upsertRows('topics', [{ id, user_id: userId, archived: true }], 'id');
        continue;
      } catch (error) {
        if (!isMissingColumnError(error)) throw error;
        extended = false; // fall through to the DELETE below
      }
    }
    await supabaseRequest(
      '/rest/v1',
      `/topics?id=eq.${encodeURIComponent(id)}&user_id=eq.${encodeURIComponent(userId)}`,
      { method: 'DELETE', prefer: 'return=minimal' }
    );
  }

  // Remember this browser's synced set for the next deletion diff.
  await saveSyncState({ topicIds: [...currentIds] });
  return { topics: topics.length, archived: deletedIds.length };
}

// --- Label overrides (user corrections) --------------------------------------
// Preferred path: one batched upsert on the Stage 4 unique index
// (user_id, match_type, match_value). Before that migration the index does
// not exist, so fall back to GET-then-PATCH/POST — still idempotent because
// the GET sees whatever a previous (possibly response-lost) attempt stored.

async function syncOverrides(userId) {
  const stored = await chrome.storage.local.get(OVERRIDES_KEY);
  const locals = (Array.isArray(stored[OVERRIDES_KEY]) ? stored[OVERRIDES_KEY] : [])
    .filter((o) => (o.type === 'domain' || o.type === 'channel') && o.value && LABEL_SET.includes(o.label))
    .map((o) => ({
      // Domain values are stored canonically (www./m. stripped) by labeler;
      // canonicalise again defensively for legacy entries.
      match_type: o.type,
      match_value: o.type === 'domain' ? canonicalHost(o.value) : o.value,
      label: o.label,
    }));
  if (!locals.length) return 0;

  const rows = locals.map((o) => ({ user_id: userId, ...o }));
  try {
    await upsertInChunks('label_overrides', rows, 'user_id,match_type,match_value');
    return locals.length;
  } catch (error) {
    if (!isMissingUniqueError(error)) throw error;
  }

  // Pre-migration fallback: no unique index yet, so reconcile one by one.
  const remote = await supabaseRequest(
    '/rest/v1',
    `/label_overrides?select=id,match_type,match_value,label&user_id=eq.${encodeURIComponent(userId)}`
  );
  const keyOf = (type, value) => `${type}|${type === 'domain' ? canonicalHost(value) : value}`;
  const byKey = new Map((Array.isArray(remote) ? remote : []).map((r) => [keyOf(r.match_type, r.match_value), r]));

  for (const local of locals) {
    const existing = byKey.get(keyOf(local.match_type, local.match_value));
    if (existing) {
      if (existing.label !== local.label) {
        await supabaseRequest('/rest/v1', `/label_overrides?id=eq.${encodeURIComponent(existing.id)}`, {
          method: 'PATCH',
          body: { label: local.label },
          prefer: 'return=minimal',
        });
      }
    } else {
      await supabaseRequest('/rest/v1', '/label_overrides', {
        method: 'POST',
        body: { user_id: userId, ...local },
        prefer: 'return=minimal',
      });
    }
  }
  return locals.length;
}

// --- The sync run -------------------------------------------------------------
// One run attempts sessions, then topics, then overrides. Subsystem failures
// are collected (each subsystem's local stamps stay consistent on its own),
// and any failure schedules one backoff retry for the whole run.

let inFlight = null; // promise of the running sync, or null
let syncAgain = false; // a trigger arrived mid-run: run once more afterwards

async function doSyncRun(reason) {
  const counts = { sessions: 0, topics: 0, archivedTopics: 0, overrides: 0, pendingAi: 0, otherAccount: 0, blockedUntagged: 0 };
  const errors = [];

  const session = await readStoredSession();
  if (!session?.email) return { ok: false, skipped: 'signed-out', counts };
  const email = session.email;
  await rememberAccount(email);
  await loadLocalSettings();
  if (!settings.SUPABASE_URL || !settings.SUPABASE_ANON_KEY) {
    errors.push('Supabase is not configured (no config.js) — see README to enable sync.');
  }
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    errors.push('Offline.');
  }

  let userId = null;
  if (!errors.length) {
    try {
      userId = await resolveUserId();
    } catch (error) {
      errors.push(error.message || String(error));
    }
  }

  if (userId) {
    // Attribution gate: untagged records attach automatically only when a
    // single account has ever used this browser, or the user explicitly
    // chose "attach" for this account set. Otherwise they stay local.
    const stored = await chrome.storage.local.get([KNOWN_ACCOUNTS_KEY, ATTRIBUTION_KEY]);
    const known = [
      ...new Set([
        ...(Array.isArray(stored[KNOWN_ACCOUNTS_KEY]) ? stored[KNOWN_ACCOUNTS_KEY] : []),
        email,
      ]),
    ];
    const mode = decisionMode(stored[ATTRIBUTION_KEY], known, email);
    const untaggedAttachable = known.length <= 1 || mode === 'attach';

    try {
      const prepared = await prepareSessions(email, userId, untaggedAttachable);
      counts.pendingAi = prepared.counts.pendingAi;
      counts.otherAccount = prepared.counts.otherAccount;
      counts.blockedUntagged = prepared.counts.blockedUntagged;
      counts.sessions = await uploadSessions(prepared, userId);
    } catch (error) {
      errors.push(error.message || String(error));
    }

    try {
      const result = await syncTopics(userId);
      counts.topics = result.topics;
      counts.archivedTopics = result.archived;
    } catch (error) {
      errors.push(error.message || String(error));
    }

    try {
      counts.overrides = await syncOverrides(userId);
    } catch (error) {
      errors.push(error.message || String(error));
    }
  }

  // Persist run status for the popup/log UI, and arm the backoff retry when
  // anything failed (success resets the failure ladder).
  const state = await loadSyncState();
  const now = Date.now();
  if (errors.length > 0) {
    const failures = (state.failures || 0) + 1;
    const delay = BACKOFF_MINUTES[Math.min(failures - 1, BACKOFF_MINUTES.length - 1)];
    const nextRetryAt = now + delay * 60_000;
    await saveSyncState({
      failures,
      lastAttemptAt: now,
      lastError: errors[0],
      nextRetryAt,
    });
    try {
      chrome.alarms.create(SYNC_RETRY_ALARM, { delayInMinutes: delay });
    } catch {
      // Alarms unavailable (odd permission state): periodic alarm still retries.
    }
    return { ok: false, reason, counts, error: errors[0], failures, nextRetryAt };
  }

  await saveSyncState({ failures: 0, lastAttemptAt: now, lastSuccessAt: now, lastError: null, nextRetryAt: null });
  return { ok: true, reason, counts };
}

// Public trigger: starts a run now, or folds into the running one (a flag
// makes the loop run once more, so updates made mid-run are not lost).
export function triggerSyncNow(reason = 'manual') {
  if (inFlight) {
    syncAgain = true;
    return inFlight;
  }
  inFlight = (async () => {
    let result = await doSyncRun(reason);
    while (syncAgain) {
      syncAgain = false;
      result = await doSyncRun('queued');
    }
    return result;
  })().finally(() => {
    inFlight = null;
  });
  return inFlight;
}

// Ask for a sync in ~30 s. tracker.js calls this after each finished
// session; using a named alarm coalesces bursts (re-creating an alarm with
// the same name simply resets its timer).
export function scheduleSyncSoon() {
  try {
    chrome.alarms.create(SYNC_SOON_ALARM, { delayInMinutes: SOON_DELAY_MINUTES });
  } catch (error) {
    console.warn('[Voidless sync] could not schedule soon-sync', error);
  }
}

// The 30-minute periodic backstop. Created only if missing: re-creating it
// on every worker wake-up would keep postponing the next firing.
async function ensurePeriodicAlarm() {
  const existing = await chrome.alarms.get(SYNC_PERIODIC_ALARM);
  if (!existing) {
    chrome.alarms.create(SYNC_PERIODIC_ALARM, { periodInMinutes: PERIODIC_MINUTES });
  }
}

// Called once from background.js at worker startup. Registers the alarm
// listener, the popup/log message handlers, and the online trigger.
export function initSync() {
  ensurePeriodicAlarm().catch(() => {});

  // Alarms wake a sleeping worker — unlike setTimeout — so every cadence
  // path (soon / retry-backoff / periodic) funnels through here.
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (
      alarm.name === SYNC_SOON_ALARM ||
      alarm.name === SYNC_RETRY_ALARM ||
      alarm.name === SYNC_PERIODIC_ALARM
    ) {
      triggerSyncNow(alarm.name).catch((error) =>
        console.warn('[Voidless sync]', error)
      );
    }
  });

  // Popup and daily-log page: SYNC_NOW runs immediately and replies with the
  // run summary; SYNC_SOON just arms the 30 s alarm (used after quick edits
  // like label fixes and topic toggles, so bursts coalesce into one run).
  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type === SYNC_NOW_MESSAGE) {
      triggerSyncNow('message').then(
        (result) => sendResponse(result),
        (error) => sendResponse({ ok: false, error: error.message })
      );
      return true; // async response
    }
    if (message?.type === SYNC_SOON_MESSAGE) {
      scheduleSyncSoon();
      sendResponse({ scheduled: true });
      return true;
    }
    return false;
  });

  // "Sync as soon as the browser comes back online": service workers do
  // receive the online event in Chromium/Edge, and the popup/log pages send
  // SYNC_NOW from their own online listeners as a belt-and-braces path.
  // The periodic alarm remains the final backstop.
  try {
    self.addEventListener('online', () => {
      triggerSyncNow('online').catch(() => {});
    });
  } catch {
    // No event target in this context — other triggers still cover sync.
  }
}

// --- Popup / log-page storage helpers (no network here) -----------------------

// Everything the popup needs to render its sync section and attribution
// banner, computed from one storage snapshot (works signed out too).
export async function loadSyncPanelState() {
  const all = await chrome.storage.local.get(null);
  const session = all[SESSION_KEY] && typeof all[SESSION_KEY] === 'object' ? all[SESSION_KEY] : null;
  const email = session?.email || null;
  const known = [
    ...new Set([
      ...(Array.isArray(all[KNOWN_ACCOUNTS_KEY]) ? all[KNOWN_ACCOUNTS_KEY] : []),
      ...(email ? [email] : []),
    ]),
  ];
  const mode = decisionMode(all[ATTRIBUTION_KEY], known, email);
  const untaggedAttachable = known.length <= 1 || mode === 'attach';

  let untaggedCount = 0;
  let pendingCount = 0;
  for (const bucketKey of bucketKeysOf(all)) {
    for (const record of all[bucketKey]) {
      if (!record.account) untaggedCount += 1;
      const mine = record.account ? record.account === email : untaggedAttachable && !!email;
      if (!mine || record.labelSrc === 'ai-pending') continue;
      if (!record.syncedAt || record.syncedLabel !== record.label) pendingCount += 1;
    }
  }

  return {
    email,
    knownAccounts: known,
    attributionMode: mode, // null = not asked/chosen yet
    needsDecision: !!email && known.length > 1 && !mode && untaggedCount > 0,
    untaggedCount,
    pendingCount,
    syncState: all[SYNC_STATE_KEY] && typeof all[SYNC_STATE_KEY] === 'object' ? all[SYNC_STATE_KEY] : {},
  };
}

// Record the user's banner choice. "attach" immediately stamps every
// untagged record with the current account (persisted locally first, so the
// following sync run uploads them under the right user_id); "local" leaves
// them untagged and local-only until the account set changes. Records that
// already carry another account's stamp are never touched either way.
export async function chooseAttribution(mode) {
  const session = await readStoredSession();
  const email = session?.email;
  if (!email) return { ok: false, error: 'Sign in first.' };

  const stored = await chrome.storage.local.get(KNOWN_ACCOUNTS_KEY);
  const known = [
    ...new Set([
      ...(Array.isArray(stored[KNOWN_ACCOUNTS_KEY]) ? stored[KNOWN_ACCOUNTS_KEY] : []),
      email,
    ]),
  ];
  await chrome.storage.local.set({
    [ATTRIBUTION_KEY]: {
      key: accountsKey(known),
      email,
      mode: mode === 'attach' ? 'attach' : 'local',
      at: Date.now(),
    },
    [KNOWN_ACCOUNTS_KEY]: known,
  });

  let stamped = 0;
  if (mode === 'attach') {
    const all = await chrome.storage.local.get(null);
    const touched = new Set();
    for (const bucketKey of bucketKeysOf(all)) {
      for (const record of all[bucketKey]) {
        if (!record.account) {
          record.account = email;
          stamped += 1;
          touched.add(bucketKey);
        }
      }
    }
    await persistBuckets(all, touched);
  }
  return { ok: true, mode: mode === 'attach' ? 'attach' : 'local', stamped };
}
