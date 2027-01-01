# Voidless

A privacy-first **active-time tracker** for students and developers, as a
Chrome/Edge extension. Voidless records how long you actually spend on each
active web page — only while you're scrolling, moving the mouse, typing, or
watching a video in the tab you're looking at — and labels that time
**productive**, **neutral**, or **distracting** against goals (topics) you
choose. It turns each week into a simple score: productive time ÷ total
active time.

**Voidless works fully on its own, with no account and no server.** Tracking,
topics, labels, the daily log, and the weekly score all run locally in your
browser. Signing in with Google (optional, free Supabase) only adds
cross-browser sync and AI-assisted labeling. See
[Optional: sign-in, sync, and AI](#optional-sign-in-sync-and-ai) below.

## Quick start (works immediately, no setup)

You need a Chromium browser: **Chrome** or **Microsoft Edge**. No build step,
no `npm install`, no account required for local use.

1. **Get the code** — clone this repository (use the `main` branch), or
   download it as a ZIP and unzip it. Keep the folder somewhere permanent.
2. **Load it into your browser**
   - Chrome: open `chrome://extensions`, turn on **Developer mode**
     (top-right), click **Load unpacked**, and select the project folder.
   - Edge: open `edge://extensions`, turn on **Developer mode**, click
     **Load unpacked**, and select the project folder.
   - The extension card should show the ID
     `bkileppeceioopopcdgohanmmjllhpfm` (pinned by `manifest.json`, same in
     Chrome and Edge).
3. **Pin it** (optional): click the puzzle-piece icon and pin **Voidless** so
   its popup is one click away.
4. **Click the Voidless icon and start browsing.** Tracking begins
   automatically for the active tab of your focused window. Add your first
   standing topic in the popup (e.g. name `Programming`, words
   `javascript, coding, python`), tick it under **Today's topics**, and
   browse — finished sessions appear in the popup with labels you can fix
   with one tap.

> **After every code update (pulling new commits, merging a PR, editing
> files): go back to `chrome://extensions` (or `edge://extensions`) and click
> the **Reload** ↻ button on the Voidless card.** Browsers do **not**
> auto-reload unpacked extensions, so without this you keep running the old
> code — the #1 cause of "the popup looks wrong / nothing works".

## How to use it

### Topics (your goals — no numeric targets)

- **Standing topics** — your long-term interests: a name plus search words.
  Tick the ones that are active **today** (your daily goals), or add
  **one-off words** that only apply to today.
- A session is judged against the topics active on the day it started.

### Tracking (active time only)

Counted: the active tab in the focused window, on `http(s)` pages, while you
scroll/move/type, or while a video **playing in that tab** needs no input.
Not counted: idle minutes (a reading session with no input for 3 minutes
ends *at your last input*), paused video, background-tab/PiP video, locked
screen, other apps/windows, `chrome://`/`file://` pages. Sessions stop on
tab switch, navigation, window blur/close, screen lock, and tab close; if
the browser closes mid-session, recovery ends it at your last confirmed
activity — never at restart time. Sessions under 1 second are dropped.

### Labels (productive / neutral / distracting)

Every finished session is labeled automatically, in this order:

1. **Your corrections** — one-tap fixes in the popup/log (per site; `www.`/
   `m.` count as the same site, other subdomains are separate; on YouTube,
   per **channel** only, never the whole domain), applied retroactively.
2. **Fixed rules** — topic-word matches; known dev/learning sites count as
   productive only while a topic is active today; known
   entertainment/social sites count as distracting. A YouTube video is
   productive only on a topic match or your channel correction.
3. **Cached AI answers**, then 4. **AI** (only when signed in with Supabase
   configured — see below). Signed out or AI unavailable → sessions the
   rules can't decide stay `neutral` ("pending") and are retried later.

Fix any label with the **Prod / Neut / Distr** buttons on its row — in the
popup (today) or in the daily log (any past day). The fix is remembered and
relabeled everywhere it applies, and scores update immediately.

### Daily log

Popup → **Daily log** opens a full-page log: pick any past day to see each
session's time range, duration, domain, title, label, source, and matched
topic, with daily totals per label. It reads this browser's local storage,
so it works offline and signed out. (Showing other devices' history in the
log is a later item — see `DECISIONS.md`.)

### Weekly score

- **Popup:** this week's percentage (productive ÷ active), always marked
  **(in progress)** — weeks run **Monday–Sunday** in your local time, and a
  session counts toward the week it *started* in.
- **Daily log → Weekly report:** the percentage for the selected day's week,
  the change vs. last week, top distracting sources (by domain; YouTube by
  channel), worst days (most distracting minutes), a clickable list of past
  weeks, and your **overall grade from all recorded time** — the only letter
  grade: **A ≥ 80%, B ≥ 65%, C ≥ 50%, D ≥ 35%, F below**. Weeks themselves
  show percentages only. A week with no finished sessions shows an empty
  state, never a misleading 0%.
- `pending` sessions count at their provisional neutral value until their
  label is decided; fixes update the score at once.

## Optional: sign-in, sync, and AI

Everything above works without this section. To also sync across
browsers/devices and enable AI labeling (free tiers only):

1. Create a free **Supabase** project and a free **Google OAuth** client;
   configure Supabase Auth (Google provider) with these redirect URLs:
   - Supabase → Authentication → URL Configuration:
     `https://bkileppeceioopopcdgohanmmjllhpfm.chromiumapp.org/`
   - Google Cloud → Authorized redirect URIs:
     `https://<YOUR_PROJECT_REF>.supabase.co/auth/v1/callback`
2. Copy `config.example.js` to **`config.js`** (gitignored — never commit
   it) and put your Supabase **Project URL** and **anon key** in it. The
   file is optional by design: without it the extension runs local-only and
   sign-in/sync/AI politely disable themselves.
3. Apply the database migrations:
   ```bash
   npm install
   npx supabase login
   npx supabase link --project-ref <YOUR_PROJECT_REF>
   npx supabase db push --remote
   ```
4. (Optional AI) Deploy the `label-session` Edge Function and set your
   Gemini API key as a Supabase secret — the key lives server-side only.

Step-by-step screenshots-in-words, deploy commands, and troubleshooting
tables live in **[SETUP.md](SETUP.md)**; settled product decisions are in
**[DECISIONS.md](DECISIONS.md)**.

### Sync behavior

- Triggers: ~30 s after a session finishes, opening the popup/daily log,
  after sign-in, when the browser comes back online, a 30-minute backstop,
  and the **Sync now** button. Offline failures retry with backoff
  (1→2→5→15→60 min). Each session uploads **exactly once** (stable id +
  upsert), even across retries.
- Uploads include the **domain** (in the `source` column), title, label +
  how it was decided, matched topic, times, end reason, and YouTube channel
  when known. **Full URLs are never uploaded.** One-off topics never sync;
  standing topics sync with today's active flags mirrored.
- Sessions recorded signed-out attach to your account on upload — unless
  more than one Google account has used this browser, in which case the
  popup asks first (nothing untagged uploads until you choose).

## Privacy

- Local first: sessions are stored in this browser (`chrome.storage.local`,
  grouped by day; newest 20,000 kept). Nothing leaves the device unless you
  sign in and sync, or (signed-in only) a session is sent to the AI labeler.
- The content script reports only *that* you scrolled/moved/typed, whether a
  video is playing, and the YouTube channel id/handle. It never reads or
  stores page text.
- The AI receives only the domain, page title, active topic names, and
  search words — never the full URL, never page text. Its API key lives in
  Supabase secrets, never in the extension or git.
- Spaces are per-browser: Chrome data does not appear in Edge (and vice
  versa) until/unless you sign in and sync; the daily log shows this
  browser's days.

## Troubleshooting

| Symptom | Likely fix |
|---|---|
| Popup stuck on **“Loading…”**, buttons do nothing | Reload the extension at `chrome://extensions` (Edge: `edge://extensions`) — unpacked extensions don't auto-reload after code changes. This was also a real startup bug with a missing `config.js` (fixed: config is now optional; local features work without it). If it persists, open the extension's service-worker console from that page and note the error. |
| No sessions recorded | The tab must be the active tab of the **focused** window on an `http(s)` page with a content script. Background-tab/PiP video doesn't count; idle >3 min ends a reading session at last input. Reload the extension once after installing/updating. |
| “Sign-in needs config.js…” | Expected in local-only mode. Copy `config.example.js` → `config.js` and fill in your Supabase URL + anon key, then reload the extension. |
| Sync shows a problem / rows missing in Supabase | Confirm you're signed in (popup status line), click **Sync now**, and check you've run `npx supabase db push --remote` and are online. The popup line shows the exact error and next retry time. |
| Popup looks like an old version | You're running old code: pull/clone the latest `main`, then **Reload** the unpacked extension (see Quick start). |
| Using Microsoft Edge | Identical steps at `edge://extensions`; same pinned ID and redirect URLs, no extra setup. Local data is per-browser until you sign in and sync. |
| Extension fails to load at all | Make sure you selected the **project folder itself** (the one containing `manifest.json`) in “Load unpacked”, and that no required file was deleted. `config.js` is *not* required anymore. |

## Project layout

| File | What it does |
|---|---|
| `manifest.json` | MV3 manifest: permissions, content script, pinned extension ID |
| `background.js` | Service worker: Google sign-in (Supabase Auth), starts tracker + sync |
| `content.js` | Page-side signals only: input activity, video play/pause, YouTube channel |
| `tracker.js` | Records local active-time sessions (day buckets, idle/recovery rules) |
| `labeler.js` | Label pipeline: corrections → rules → cache → AI; topics storage |
| `sync.js` | Offline-first sync to Supabase (idempotent upserts, backoff, attribution) |
| `score.js` | Pure weekly/overall score math — no UI, no storage (Android will reuse these rules) |
| `settings.js` | Optional `config.js` overlay with safe local-only defaults |
| `popup.html` / `popup.js` | Toolbar popup: sign-in, sync status, topics, today's sessions, week % |
| `log.html` / `log.js` | Daily log page: past days, weekly report, overall grade |
| `config.example.js` | Template → copy to gitignored `config.js` for sign-in/sync/AI |
| `supabase/` | Migrations + `label-session` Edge Function (holds the AI key server-side) |
| `SETUP.md` / `DECISIONS.md` | Full setup guide / settled product decisions |

No build step and no runtime dependencies: plain ES modules loaded directly
by the browser. The Supabase CLI is the only dev dependency (migrations and
Edge Function deploys).

## Status

Stages 1–4 and Stage 6 (this extension) are implemented. Stage 5 — the
Android app — is **postponed** to a separate repository; desktop/VS Code/
iPhone clients may follow later. See `DECISIONS.md` for the roadmap and the
reasons behind each decision.
