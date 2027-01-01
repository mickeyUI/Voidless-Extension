# Voidless — Decisions

Settled decisions, recorded so they are not re-asked every stage.

**How to use this file:** read it at the start of every stage. Do not ask
about anything recorded here again — only ask questions these decisions do
not answer. Do not build anything below ahead of its stage.

## Product

- Voidless is for students and developers, mostly developers.
- Labels: `productive`, `neutral`, `distracting`.
- Topics are a standing list plus a daily active choice (plus one-offs for
  the day). Active topics are the goals — **no numeric targets**.
- Only active topics can make a video productive.
- Corrections match per site: `www.` and `m.` count as the same site, other
  subdomains are separate (`docs.` ≠ `mail.`). On YouTube, corrections are
  per channel only, never the whole domain.
- No correction suggestions / auto-learned rules.
- History beyond today belongs in the daily log (Stage 4), not the popup.

## Tracking

- Offline-first: local storage is the source of truth until its sync stage.
  Tracking works signed out, on http(s) pages only.
- Only active time counts: input (scroll / mouse / typing) or a video
  playing in the active tab. Idle timeout 3 minutes (configurable in
  `config.js`); idle sessions end at the last input. Background-tab and
  picture-in-picture video do not count.
- If the browser closes or the worker stops mid-session, the recovered
  session ends at the last confirmed activity — never at restart time.
- Sessions under 1 second are dropped. At most 20,000 finished sessions are
  kept, grouped by day, oldest pruned. No `unlimitedStorage` permission.

## Labeling & AI

- Pipeline order: user corrections → fixed rules → cache → AI.
- Signed out, AI unavailable, or a video matching no topic → neutral.
  Undecided records stay `ai-pending` and are backfilled from the popup when
  signed in (max 20 AI calls per open).
- AI: a single provider, **Google Gemini Flash-Lite** on the free tier,
  called only through the Supabase Edge Function `label-session`. No
  provider fallback. The API key lives in Supabase secrets — never in the
  extension, never in git. Only signed-in users may call it.
- The extension sends the AI only the domain, page title, active topic
  names, and search words — never the full URL, never page text.
- The content script reports only input activity, video play/pause, and the
  YouTube channel id/handle. It never reads or stores page text.
- Known dev/edu sites count as productive only while at least one topic is
  active that day.

## Sync & score (future stages — do not build early)

- Supabase with Google sign-in only. The user applies migrations with the
  Supabase CLI.
- `config.js` is an **optional runtime overlay** (`settings.js` dynamically
  imports it; nothing may statically import it). A fresh clone without it
  must load and run fully local — sign-in/sync/AI disable themselves with a
  clear message. (Fix for the post-merge "popup stuck on Loading…" bug: a
  missing static dependency aborted the whole module graph.)
- Stage 4 (sync + daily log): when uploading earlier untagged local
  records, attach the user's id at upload time. If more than one account
  has ever used this browser, ask the user first — never guess attribution.
- `sessions.source` holds the **domain** for extension rows and the **app
  name** for Android rows (the shared schema's intent). Full URLs are never
  uploaded or stored — domain only, no URL column.
- Stage 4's daily log is **local-first** (this browser's storage, works
  offline/signed out). Cross-device cloud history in the log is a **later
  item** — explicitly **not** Stage 5 (that is the Android app, in a
  separate repo). Revisit only after Stage 5, when the extension gains
  pull-down sync from Supabase.
- Shared-browser caveat (accepted for now, single-user development):
  topics and label overrides are currently device-global in local storage
  and upload to whichever account is signed in — per-account isolation is
  **not** implemented for them yet. Session records are already stamped
  per account. This **must be fixed before any public release**.
- Pre-Stage-4 multi-account history cannot be detected (no account stamps
  existed then). Accepted limitation: no manual prompt — the first
  sign-in after Stage 4 becomes the known account for attribution.
- Stage 6 score (extension only): weekly score = productive time / total
  active time from **local** extension sessions. Weeks start on Monday in
  local time; a session belongs to the week/day it **started** in.
  `ai-pending` sessions count at their provisional label until AI or a
  user fix changes it (scores are recomputed from records, never cached,
  so fixes update the score immediately). Weeks display a **percentage
  only** (no weekly letter grade); the popup shows the current week's
  percentage.
- Overall grade from **all recorded time** (shown on the daily log page
  only): A ≥ 80%, B ≥ 65%, C ≥ 50%, D ≥ 35%, F below 35%. Computed from
  the exact ratio, not the rounded display percentage.
- Stage 5 (Android app, separate repo) is **postponed** — not built as
  part of Stage 6. When Android exists it follows the same score rules
  (`score.js` is the pure, UI-free reference); a combined cross-device
  score waits until pull-down sync exists (see the cloud-history item
  above).

## Roadmap

1. Stage 4 — sync and daily log.
2. Stage 5 — Android app (separate repo). **POSTPONED** — build later, do
   not build in this repo ahead of its stage.
3. Stage 6 — weekly score (extension only, local sessions).
4. Later: Android app (Stage 5, postponed), desktop software, VS Code,
   iPhone.

## Rules for every stage

- Free tiers only. Very fast and light on resources; event-driven, no
  per-second timers.
- Comment all code — the user learns from this project.
- Work on the session branch; open a PR into `main`; never merge or push to
  `main` yourself. Never add an AI co-author/contributor line to commits —
  commits are the user's alone.
- Show a plan and wait for approval before coding. Build only what is
  asked; other ideas go in a questions list, unapplied.
- Report tracking bugs found during a stage and ask before fixing them,
  unless fixing them is already part of the approved stage plan.
- The extension works in Chrome and Edge (same Chromium APIs, same pinned
  extension ID). Until sync arrives, data is stored per browser.
