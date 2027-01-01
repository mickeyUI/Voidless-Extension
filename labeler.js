// labeler.js — Stage 3 labeling engine (shared by background.js/tracker.js
// and popup.js; imported, never run on its own).
//
// Every finished session gets a label: 'productive' | 'neutral' |
// 'distracting', judged against the topics the user chose for that day
// (standing topics switched on for the day + one-off words for that day).
// The pipeline runs in this fixed order (Stage 3 spec):
//
//   1. CORRECTIONS — the user's own one-tap fixes, remembered per site
//      (domain) or per YouTube channel. On YouTube ONLY channel corrections
//      exist, never a whole-domain one.
//   2. RULES — deterministic local rules: topic-word match in title/URL,
//      known dev/edu sites, known entertainment/social sites.
//   3. CACHE — earlier AI answers for the same site/channel under the same
//      set of active topic words.
//   4. AI — a Supabase Edge Function (label-session) that holds the AI key
//      server-side and verifies the user is signed in. Signed out, or AI
//      unreachable, means the session stays 'neutral' for now (pending).
//
// YouTube special cases: a video is 'productive' ONLY when it matches an
// active topic (locally checked, or corrected by the user). With no match,
// cache/AI may still call it 'distracting' vs 'neutral' — but never
// 'productive'.
//
// Everything here is local storage only (Stage 3: no syncing yet). Storage:
//   topics          — standing library: [{id, name, words[]}]
//   topicDays       — {'YYYY-MM-DD': {ids:[topicId], oneOffs:[{id,words[]}]}}
//   labelOverrides  — [{type:'domain'|'channel', value, label}]  (corrections)
//   labelCache      — {'<identity>|<topicsHash>': {label, at}}   (AI answers)
// Finished session records (written by tracker.js buckets) gain:
//   label, labelSrc ('correction'|'rule'|'cache'|'ai'|'ai-pending'),
//   topic (name of the matched active standing topic, Stage 4, or null),
//   and channel (YouTube channel id/handle, when known).
// Stage 4 sync (sync.js) reads those fields; applyCorrection below deliberately
// leaves `topic` untouched — the matched topic is a fact even when the user
// overrules the label it produced.
//
// PRIVACY: the AI request sends ONLY the page domain, page title, active
// topic names and search words — never the full URL and never page text.

// Settings are read LIVE from settings.js (see its header): config.js is an
// optional, gitignored override that may not exist at all in a fresh clone.
// Statically importing it here used to abort this entire module graph when
// the file was missing — the "popup stuck on Loading…" bug. loadLocalSettings
// is awaited inside freshAccessToken() below before any URL is built.
import { loadLocalSettings, settings } from './settings.js';

// The three labels, in the order the popup shows its buttons.
export const LABEL_SET = ['productive', 'neutral', 'distracting'];

// --- Storage keys -----------------------------------------------------------
const TOPICS_KEY = 'topics';
const TOPIC_DAYS_KEY = 'topicDays';
const OVERRIDES_KEY = 'labelOverrides';
const CACHE_KEY = 'labelCache';
// Stage 1 auth session (written by background.js). We only READ it here, and
// write back refreshed tokens in the same shape if we refresh (see below).
const USER_SESSION_KEY = 'supabaseSession';
const DAY_BUCKET_PREFIX = 'sessions:';

// How long an AI request may take before we give up and leave the record
// pending for the popup backfill pass.
const AI_TIMEOUT_MS = 12_000;
// Cache size guard: remember at most this many AI answers, oldest first out.
const CACHE_MAX_ENTRIES = 1_000;
// Popup-open backfill (Stage 3 spec): at most this many AI calls per open,
// and stop early after repeated failures (provider likely down).
const BACKFILL_MAX_AI_CALLS = 20;
const BACKFILL_MAX_FAILURES = 3;
// Bounds for user-entered topic data (keeps storage and prompts sane).
const MAX_STANDING_TOPICS = 100;
const MAX_WORDS_PER_TOPIC = 20;
const MAX_WORD_CHARS = 40;
const MAX_TOPIC_NAME_CHARS = 60;
// Daily choices older than this are forgotten (popup writes prune them).
const TOPIC_DAY_RETENTION = 7;

// --- Date helpers -----------------------------------------------------------

const pad2 = (n) => String(n).padStart(2, '0');

// Local calendar day of a timestamp: 'YYYY-MM-DD'. (tracker.js keeps its own
// bucket-key helper with the sessions: prefix; this is the bare date part.)
export function localDayKey(timestamp) {
  const d = new Date(timestamp);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

// The sessions-bucket storage key for a session that STARTED at `timestamp`
// (same scheme as tracker.js, duplicated here so labeler stays standalone).
function sessionBucketKey(timestamp) {
  return `${DAY_BUCKET_PREFIX}${localDayKey(timestamp)}`;
}

// --- Host classification helpers --------------------------------------------

// YouTube is special-cased throughout: corrections are per-channel, and
// 'productive' requires a topic match.
export function isYouTubeHost(host) {
  return host === 'youtube.com' || (typeof host === 'string' && host.endsWith('.youtube.com'));
}

// True when `host` is `base` or a subdomain of it ('www.reddit.com' matches
// 'reddit.com', 'm.reddit.com' too — but 'notreddit.com' does not).
function hostWithin(host, base) {
  return host === base || host.endsWith('.' + base);
}

// Canonical site identity for corrections and the AI cache (settled
// decision): a leading "www." or "m." is stripped, so those variants share
// one identity — but other subdomains stay separate sites, since
// docs.example.com and mail.example.com are different places.
export function canonicalHost(host) {
  if (typeof host !== 'string') return '';
  return host.replace(/^(www|m)\./, '');
}

// Known developer / learning sites. With at least one active topic today
// these count as productive even without a word match (Stage 3 decision);
// `*.edu` hostnames count too (universities, schools).
const DEV_EDU_HOSTS = [
  'github.com', 'gitlab.com', 'bitbucket.org',
  'stackoverflow.com', 'stackexchange.com',
  'developer.mozilla.org', 'devdocs.io',
  'freecodecamp.org', 'khanacademy.org', 'geeksforgeeks.org', 'w3schools.com',
  'leetcode.com', 'codepen.io', 'jsfiddle.net',
  'docs.python.org',
];
function isDevEduHost(host) {
  return host.endsWith('.edu') || DEV_EDU_HOSTS.some((base) => hostWithin(host, base));
}

// Known entertainment/social sites: distracting when no active topic matches.
const DISTRACTING_HOSTS = [
  'netflix.com', 'hulu.com', 'twitch.tv', 'tiktok.com',
  'instagram.com', 'facebook.com', 'x.com', 'twitter.com',
  'reddit.com', '9gag.com',
];
function isDistractingHost(host) {
  return DISTRACTING_HOSTS.some((base) => hostWithin(host, base));
}

// --- Word matching ----------------------------------------------------------

// Turn free-form user input ("JavaScript, coding; bugs!") into a clean word
// list: split on commas/semicolons/whitespace, lowercase, trim punctuation
// from the ends (unicode-aware), de-duplicate, cap count and length.
export function normalizeWords(input) {
  const seen = new Set();
  const words = [];
  for (const raw of String(input || '').split(/[\s,;]+/)) {
    const word = raw
      .trim()
      .toLowerCase()
      .replace(/^[^\p{L}\p{N}@]+|[^\p{L}\p{N}@]+$/gu, '');
    if (!word || seen.has(word)) continue;
    seen.add(word);
    words.push(word.slice(0, MAX_WORD_CHARS));
    if (words.length >= MAX_WORDS_PER_TOPIC) break;
  }
  return words;
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Does `text` contain any of `words`? Single words match on word boundaries
// (so "cat" doesn't fire inside "education"); multi-word phrases match as
// substrings. Case-insensitive. Note \b is ASCII-oriented — accented words
// still match as substrings at string edges in most real titles.
export function textMatchesWords(text, words) {
  if (!words || words.length === 0) return false;
  const haystack = ` ${(text || '').toLowerCase()} `;
  return words.some((word) =>
    word.includes(' ')
      ? haystack.includes(word)
      : new RegExp(`\\b${escapeRegExp(word)}\\b`).test(haystack)
  );
}

// Short fingerprint of the active word set. Cache keys include it, so when
// the user changes today's topics, yesterday's AI answers stop matching —
// they were judged against different goals.
function topicsFingerprint(words) {
  let hash = 5381;
  const joined = [...words].sort().join(',');
  for (let i = 0; i < joined.length; i++) {
    hash = ((hash << 5) + hash + joined.charCodeAt(i)) >>> 0;
  }
  return 'h' + hash.toString(36);
}

// --- Topics storage (standing library + per-day choices) --------------------

function newTopicId() {
  // crypto.randomUUID exists in service workers and extension pages.
  return globalThis.crypto?.randomUUID
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

// Forget daily choices older than the retention window. Keys are ISO dates,
// so lexicographic comparison IS chronological comparison.
function pruneTopicDays(topicDays) {
  const cutoff = localDayKey(Date.now() - (TOPIC_DAY_RETENTION - 1) * 86_400_000);
  for (const key of Object.keys(topicDays)) {
    if (key < cutoff) delete topicDays[key];
  }
  return topicDays;
}

export async function loadTopicsState() {
  const stored = await chrome.storage.local.get([TOPICS_KEY, TOPIC_DAYS_KEY]);
  return {
    topics: Array.isArray(stored[TOPICS_KEY]) ? stored[TOPICS_KEY] : [],
    topicDays:
      stored[TOPIC_DAYS_KEY] && typeof stored[TOPIC_DAYS_KEY] === 'object'
        ? stored[TOPIC_DAYS_KEY]
        : {},
  };
}

async function saveTopicsState(topics, topicDays) {
  await chrome.storage.local.set({
    [TOPICS_KEY]: topics,
    [TOPIC_DAYS_KEY]: pruneTopicDays(topicDays),
  });
}

// Add a standing topic. Returns the topic, or null if the words list is
// empty / the library is full (the popup shows a hint in those cases).
export async function addStandingTopic(name, wordsInput) {
  const words = normalizeWords(wordsInput);
  if (words.length === 0) return null;
  const { topics, topicDays } = await loadTopicsState();
  if (topics.length >= MAX_STANDING_TOPICS) return null;
  const topic = {
    id: newTopicId(),
    name: (String(name || '').trim().slice(0, MAX_TOPIC_NAME_CHARS) || 'Topic'),
    words,
  };
  topics.push(topic);
  await saveTopicsState(topics, topicDays);
  return topic;
}

// Remove a standing topic everywhere (library + any daily choices).
export async function deleteStandingTopic(topicId) {
  const { topics, topicDays } = await loadTopicsState();
  const nextTopics = topics.filter((t) => t.id !== topicId);
  for (const day of Object.values(topicDays)) {
    if (Array.isArray(day?.ids)) day.ids = day.ids.filter((id) => id !== topicId);
  }
  await saveTopicsState(nextTopics, topicDays);
}

// Switch a standing topic on/off for one day (the popup passes today's key).
export async function setDailyTopicActive(dayKey, topicId, active) {
  const { topics, topicDays } = await loadTopicsState();
  const day = topicDays[dayKey] || { ids: [], oneOffs: [] };
  day.ids = Array.isArray(day.ids) ? day.ids : [];
  day.oneOffs = Array.isArray(day.oneOffs) ? day.oneOffs : [];
  day.ids = active
    ? [...new Set([...day.ids, topicId])]
    : day.ids.filter((id) => id !== topicId);
  topicDays[dayKey] = day;
  await saveTopicsState(topics, topicDays);
}

// Add a one-off topic (words for a single day only; never enters the library).
export async function addOneOffTopic(wordsInput) {
  const words = normalizeWords(wordsInput);
  if (words.length === 0) return null;
  const { topics, topicDays } = await loadTopicsState();
  const dayKey = localDayKey(Date.now());
  const day = topicDays[dayKey] || { ids: [], oneOffs: [] };
  day.ids = Array.isArray(day.ids) ? day.ids : [];
  day.oneOffs = Array.isArray(day.oneOffs) ? day.oneOffs : [];
  const entry = { id: newTopicId(), words };
  day.oneOffs.push(entry);
  topicDays[dayKey] = day;
  await saveTopicsState(topics, topicDays);
  return entry;
}

// Remove a one-off entry from a day.
export async function removeOneOffTopic(dayKey, entryId) {
  const { topics, topicDays } = await loadTopicsState();
  const day = topicDays[dayKey];
  if (day && Array.isArray(day.oneOffs)) {
    day.oneOffs = day.oneOffs.filter((o) => o.id !== entryId);
  }
  await saveTopicsState(topics, topicDays);
}

// --- Label context ----------------------------------------------------------
// Everything the pipeline needs for one day, loaded in a single storage read:
// the day's active words (standing choices + one-offs), topic names (for the
// AI prompt), corrections, and the AI cache.

export async function loadLabelContext(dayKey) {
  const stored = await chrome.storage.local.get([
    TOPICS_KEY,
    TOPIC_DAYS_KEY,
    OVERRIDES_KEY,
    CACHE_KEY,
  ]);
  const topics = Array.isArray(stored[TOPICS_KEY]) ? stored[TOPICS_KEY] : [];
  const topicDays =
    stored[TOPIC_DAYS_KEY] && typeof stored[TOPIC_DAYS_KEY] === 'object'
      ? stored[TOPIC_DAYS_KEY]
      : {};
  const day = topicDays[dayKey] || { ids: [], oneOffs: [] };
  const activeIds = new Set(Array.isArray(day.ids) ? day.ids : []);

  const wordsSet = new Set();
  const topicNames = [];
  // Stage 4: keep the active standing topics as individual entries (not just
  // a merged word soup) so labeling can record WHICH topic matched a session.
  // That name is stored on the record (`topic`) and synced to the sessions
  // table's topic column. One-offs have no name, so they stay word-only here.
  const activeTopics = [];
  for (const topic of topics) {
    if (!activeIds.has(topic.id)) continue;
    topicNames.push(topic.name);
    activeTopics.push({ id: topic.id, name: topic.name, words: [...(topic.words || [])] });
    for (const word of topic.words || []) wordsSet.add(word);
  }
  for (const oneOff of day.oneOffs || []) {
    for (const word of oneOff.words || []) wordsSet.add(word);
  }
  const words = [...wordsSet];

  return {
    dayKey,
    topics,
    topicDays,
    words, // today's search words (lowercase, de-duplicated)
    topicNames, // names of active standing topics (for the AI prompt)
    activeTopics, // per-topic entries (Stage 4 matched-topic capture)
    hasTopics: words.length > 0,
    fingerprint: topicsFingerprint(words),
    overrides: Array.isArray(stored[OVERRIDES_KEY]) ? stored[OVERRIDES_KEY] : [],
    cache:
      stored[CACHE_KEY] && typeof stored[CACHE_KEY] === 'object' ? stored[CACHE_KEY] : {},
  };
}

// --- Pipeline stage 1+2+3: corrections, rules, cache (all local) -----------

// The identity a session's label is cached under: the YouTube channel when
// known (each channel judges separately), otherwise the canonical hostname
// (www./m. stripped — see canonicalHost).
export function identityOf(record) {
  if (isYouTubeHost(record.domain) && record.channel) {
    return `channel:${record.channel}`;
  }
  return `domain:${canonicalHost(record.domain)}`;
}

// Stage 1: the user's corrections. YouTube: channel only — a domain entry
// for youtube.com is deliberately ignored even if one somehow exists.
function correctionLabel(record, overrides) {
  if (isYouTubeHost(record.domain)) {
    if (!record.channel) return null;
    return overrides.find((o) => o.type === 'channel' && o.value === record.channel)?.label ?? null;
  }
  // Compare canonical forms on BOTH sides, so corrections saved before this
  // normalization existed (stored with a www. prefix) still match.
  return (
    overrides.find(
      (o) => o.type === 'domain' && canonicalHost(o.value) === canonicalHost(record.domain)
    )?.label ?? null
  );
}

// Stage 2: fixed local rules. Returns {label, labelSrc:'rule'} or null when
// the rules have no opinion (fall through to cache/AI).
function ruleLabel(record, ctx) {
  const text = `${record.title || ''} ${record.url || ''}`;
  const matched = ctx.hasTopics && textMatchesWords(text, ctx.words);

  if (isYouTubeHost(record.domain)) {
    // Matched a topic → productive. No match → NO local opinion: cache/AI
    // decide between distracting and neutral (Stage 3 decision), and the
    // AI stage additionally forbids 'productive' here.
    return matched ? { label: 'productive', labelSrc: 'rule' } : null;
  }
  if (matched) return { label: 'productive', labelSrc: 'rule' };
  if (ctx.hasTopics && isDevEduHost(record.domain)) {
    return { label: 'productive', labelSrc: 'rule' };
  }
  if (isDistractingHost(record.domain)) {
    return { label: 'distracting', labelSrc: 'rule' };
  }
  return null;
}

// Stage 3: cached AI answers (identity + today's-words fingerprint).
function cacheLookup(record, ctx) {
  const hit = ctx.cache[`${identityOf(record)}|${ctx.fingerprint}`];
  return hit && LABEL_SET.includes(hit.label) ? hit.label : null;
}

async function cacheStore(record, ctx, label) {
  ctx.cache[`${identityOf(record)}|${ctx.fingerprint}`] = { label, at: Date.now() };
  const entries = Object.entries(ctx.cache);
  if (entries.length > CACHE_MAX_ENTRIES) {
    // Drop the oldest answers first (by when they were stored).
    entries.sort((a, b) => (a[1]?.at || 0) - (b[1]?.at || 0));
    for (const [key] of entries.slice(0, entries.length - CACHE_MAX_ENTRIES)) {
      delete ctx.cache[key];
    }
  }
  await chrome.storage.local.set({ [CACHE_KEY]: ctx.cache });
}

// Stage 4: the name of the first active standing topic whose words match
// this record's title/URL, or null when none matches. Stored on the record
// as `topic` so the daily log (and later the weekly score) can show which
// goal a session served. Computed independently of the label outcome: a
// correction may overrule the label, but the matched topic is still a fact.
export function matchedTopicName(record, ctx) {
  const text = `${record.title || ''} ${record.url || ''}`;
  for (const topic of ctx.activeTopics || []) {
    if (textMatchesWords(text, topic.words)) return topic.name;
  }
  return null;
}

// Run stages 1–3. Returns {label, labelSrc, topic} or null (AI must decide).
export function classifySync(record, ctx) {
  const topic = matchedTopicName(record, ctx);
  const correction = correctionLabel(record, ctx.overrides);
  if (correction) return { label: correction, labelSrc: 'correction', topic };
  const rule = ruleLabel(record, ctx);
  if (rule) return { ...rule, topic };
  const cached = cacheLookup(record, ctx);
  if (cached) return { label: cached, labelSrc: 'cache', topic };
  return null;
}

// --- Stage 4: AI via the Supabase Edge Function ------------------------------
// The extension never holds an AI key. It calls our own Edge Function
// (label-session), which verifies the signed-in user and calls the AI
// provider server-side. Swapping providers = editing that function only.

async function readUserSession() {
  const stored = await chrome.storage.local.get(USER_SESSION_KEY);
  const session = stored[USER_SESSION_KEY];
  return session && session.accessToken ? session : null;
}

// True when a Stage 1 sign-in exists (token may still need refresh — the AI
// request path handles that). Used by the popup backfill gate.
export async function isSignedIn() {
  return (await readUserSession()) !== null;
}

// A currently valid access token, refreshing the stored one when it is about
// to expire. This mirrors background.js's refresh (same storage key, same
// shape) rather than messaging the worker, keeping labeler usable from both
// the worker and the popup. Returns null when signed out / refresh fails —
// callers then treat the AI as unavailable (label stays neutral).
async function freshAccessToken() {
  const session = await readUserSession();
  if (!session) return null;
  if (session.expiresAt > Date.now() + 60_000) return session.accessToken;
  // Overlay config.js now (cached after the first call) so settings.SUPABASE_URL
  // is populated even when this runs in the popup before background.js has
  // loaded it. With no config at all this simply stays '' and AI is skipped.
  await loadLocalSettings();
  if (!settings.SUPABASE_URL || !session.refreshToken) return null;
  try {
    const response = await fetch(`${settings.SUPABASE_URL}/auth/v1/token?grant_type=refresh_token`, {
      method: 'POST',
      headers: { apikey: settings.SUPABASE_ANON_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ refresh_token: session.refreshToken }),
    });
    if (!response.ok) return null;
    const data = await response.json();
    await chrome.storage.local.set({
      [USER_SESSION_KEY]: {
        accessToken: data.access_token,
        // Supabase rotates refresh tokens; always store the newest pair.
        refreshToken: data.refresh_token || session.refreshToken,
        expiresAt: Date.now() + data.expires_in * 1000,
        email: session.email,
        // Stage 4: preserve the user id sync.js stores here (it writes rows
        // with this user_id); without this line a refresh would drop it.
        userId: session.userId || null,
      },
    });
    return data.access_token;
  } catch {
    return null;
  }
}

// Ask the Edge Function for a label. Sends ONLY: domain, page title, active
// topic names, search words (never the full URL, never page text).
// Returns a label string, or null when signed out / function or AI failed
// (the record then stays 'ai-pending' for a later backfill attempt).
export async function requestAiLabel(record, ctx) {
  const token = await freshAccessToken();
  if (!token || !settings.SUPABASE_URL) return null;

  const payload = {
    domain: record.domain || '',
    title: (record.title || '').slice(0, 300),
    topics: ctx.topicNames.slice(0, 10),
    searchWords: ctx.words.slice(0, 40),
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), AI_TIMEOUT_MS);
  try {
    const response = await fetch(`${settings.SUPABASE_URL}/functions/v1/label-session`, {
      method: 'POST',
      headers: {
        apikey: settings.SUPABASE_ANON_KEY,
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    if (!response.ok) return null;
    const data = await response.json().catch(() => null);
    if (!data || !LABEL_SET.includes(data.label)) return null;

    // YouTube gate (Stage 3 decision): the AI may call an unmatched video
    // distracting or neutral, but 'productive' requires a local topic match.
    if (data.label === 'productive' && isYouTubeHost(record.domain)) {
      const text = `${record.title || ''} ${record.url || ''}`;
      const matched = ctx.hasTopics && textMatchesWords(text, ctx.words);
      if (!matched) return 'neutral';
    }
    return data.label;
  } catch {
    return null; // network error / timeout / function down — caller keeps pending
  } finally {
    clearTimeout(timer);
  }
}

// Try the AI for one record; on success also cache the answer for next time.
// Returns {label, labelSrc:'ai', topic} or null (stay pending).
export async function tryAiUpgrade(record, ctx) {
  const label = await requestAiLabel(record, ctx);
  if (!label) return null;
  await cacheStore(record, ctx, label);
  return { label, labelSrc: 'ai', topic: matchedTopicName(record, ctx) };
}

// --- Editing stored records --------------------------------------------------
// Finished sessions live in per-day buckets (tracker.js). Rewriting one
// record means rewriting its day bucket — done only on AI upgrades,
// corrections, and backfills, never per-session in the hot path.

// Find a record in its bucket by (start, url, domain) and merge `fields`.
export async function patchRecordInBucket(record, fields) {
  const key = sessionBucketKey(record.start);
  const stored = await chrome.storage.local.get(key);
  const bucket = Array.isArray(stored[key]) ? stored[key] : [];
  const index = bucket.findIndex(
    (r) => r.start === record.start && r.url === record.url && r.domain === record.domain
  );
  if (index === -1) return false;
  bucket[index] = { ...bucket[index], ...fields };
  await chrome.storage.local.set({ [key]: bucket });
  return true;
}

// Save a user's one-tap correction and retroactively relabel every stored
// session it applies to:
//   * YouTube with a known channel → channel correction (never domain);
//   * YouTube without a channel    → fixes just that one session;
//   * any other site               → domain correction (canonical hostname:
//                                    www./m. variants count as the same site).
// Returns how many stored records changed label source/value.
export async function applyCorrection(recordLike, label) {
  if (!LABEL_SET.includes(label)) return { saved: 0 };
  const youTube = isYouTubeHost(recordLike.domain);

  const stored = await chrome.storage.local.get(OVERRIDES_KEY);
  let overrides = Array.isArray(stored[OVERRIDES_KEY]) ? stored[OVERRIDES_KEY] : [];

  if (!(youTube && !recordLike.channel)) {
    const entry = youTube
      ? { type: 'channel', value: recordLike.channel, label }
      : { type: 'domain', value: canonicalHost(recordLike.domain), label };
    // Upsert: drop any existing entry for the same target (canonical compare
    // for domains, so a legacy 'www.example.com' entry is replaced cleanly).
    overrides = overrides.filter(
      (o) =>
        !(
          o.type === entry.type &&
          (entry.type === 'domain' ? canonicalHost(o.value) === entry.value : o.value === entry.value)
        )
    );
    overrides.push(entry);
    await chrome.storage.local.set({ [OVERRIDES_KEY]: overrides });
  }

  const matches = (r) =>
    youTube
      ? recordLike.channel
        ? r.channel === recordLike.channel
        : r.start === recordLike.start && r.url === recordLike.url && r.domain === r.domain
      : canonicalHost(r.domain) === canonicalHost(recordLike.domain);

  const all = await chrome.storage.local.get(null);
  let saved = 0;
  for (const [key, value] of Object.entries(all)) {
    if (!key.startsWith(DAY_BUCKET_PREFIX) || !Array.isArray(value)) continue;
    let changed = false;
    const next = value.map((r) => {
      if (matches(r) && (r.label !== label || r.labelSrc !== 'correction')) {
        changed = true;
        saved += 1;
        return { ...r, label, labelSrc: 'correction' };
      }
      return r;
    });
    if (changed) await chrome.storage.local.set({ [key]: next });
  }
  return { saved };
}

// --- Backfill ----------------------------------------------------------------
// Records finished while the AI was not reached (signed out at the time, AI
// error, or the worker died mid-flight) sit at label 'neutral' with
// labelSrc 'ai-pending'. The popup calls this on open: signed-in only, at
// most BACKFILL_MAX_AI_CALLS AI requests, stopping after repeated failures.
// Records are judged against THEIR OWN day's topics, not today's.

export async function backfillPendingLabels(maxAiCalls = BACKFILL_MAX_AI_CALLS) {
  if (!(await isSignedIn())) return { attempted: 0, labeled: 0 };

  const all = await chrome.storage.local.get(null);
  const pending = [];
  for (const [key, value] of Object.entries(all)) {
    if (!key.startsWith(DAY_BUCKET_PREFIX) || !Array.isArray(value)) continue;
    for (const record of value) {
      if (record.labelSrc === 'ai-pending') pending.push(record);
    }
  }
  pending.sort((a, b) => a.start - b.start); // oldest first

  let attempted = 0;
  let labeled = 0;
  let failures = 0;
  const contextByDay = new Map();

  for (const record of pending) {
    if (attempted >= maxAiCalls || failures >= BACKFILL_MAX_FAILURES) break;
    const dayKey = localDayKey(record.start);
    if (!contextByDay.has(dayKey)) {
      contextByDay.set(dayKey, await loadLabelContext(dayKey));
    }
    const ctx = contextByDay.get(dayKey);

    // Local stages may now decide (topics/corrections changed meanwhile) —
    // that costs no AI call.
    const local = classifySync(record, ctx);
    if (local) {
      if (await patchRecordInBucket(record, local)) labeled += 1;
      continue;
    }

    attempted += 1;
    const ai = await tryAiUpgrade(record, ctx);
    if (ai) {
      if (await patchRecordInBucket(record, ai)) labeled += 1;
    } else {
      failures += 1; // count toward stopping early; record stays pending
    }
  }
  return { attempted, labeled };
}
