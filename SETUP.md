# Voidless — Setup Guide

Follow these steps in order. Everything below uses **free tiers only** (Google Cloud OAuth, Supabase Free plan, Chrome). You will not need to touch your database until step 8 — Google sign-in works before the tables exist.

## 1. Install the local tooling

In this folder, run:

```bash
npm install
```

This installs the Supabase CLI as a dev dependency (from `package.json`). It is the only npm package in the project; the extension itself has zero runtime dependencies.

## 2. Create your local config file

Copy `config.example.js` to `config.js`:

```bash
cp config.example.js config.js
```

Leave the placeholder values for now — you only need the file to exist so Chrome can load the extension. `config.js` is in `.gitignore`, so your project details never get committed.

## 3. Load the extension and check its ID

1. Open Chrome and go to `chrome://extensions` (Microsoft Edge: `edge://extensions` — the rest of this guide is identical).
2. Turn on **Developer mode** (toggle in the top right).
3. Click **Load unpacked** and select this project folder.
4. On the Voidless card, check the **ID**: `bkileppeceioopopcdgohanmmjllhpfm`. You will use it in step 5.

> Why is the ID fixed? Normally Chrome derives an unpacked extension's ID from its folder path, so moving the folder changes the ID and breaks sign-in. The `"key"` field in `manifest.json` pins this ID instead, so the redirect URL below stays valid wherever you load the folder from. The private key that matches it is deliberately not in this repo — you don't need it for unpacked development or for uploading the source to the Chrome Web Store; it would only be needed to build a signed `.crx` file yourself.

## 4. Create a Google OAuth client (Google Cloud Console)

1. Go to <https://console.cloud.google.com/> and create a free project (e.g. "Voidless").
2. Go to **APIs & Services → OAuth consent screen**:
   - Choose **External** and click **Create**.
   - Enter an app name (`Voidless`), your email under **User support email**, and your email under **Developer contact information**.
   - Save and continue through the scopes and test-users pages. On **Test users**, click **Add users** and add the Google account you will sign in with. (While the app is in "Testing" mode, only listed test users can sign in — this is free and normal.)
3. Go to **APIs & Services → Credentials → Create Credentials → OAuth client ID**:
   - Application type: **Web application** (not "Chrome App" — Google talks to Supabase, not directly to the extension).
   - Name: `Voidless`.
   - Under **Authorized redirect URIs**, add Supabase's callback URL:
     `https://<YOUR_PROJECT_REF>.supabase.co/auth/v1/callback`
     (If you haven't created your Supabase project yet, do step 5 first and come back here; the exact URL is shown in Supabase's Google provider settings.)
   - Click **Create** and copy the **Client ID** and **Client Secret**.

> The two redirect URLs live in different places: **Google Cloud** gets Supabase's `/auth/v1/callback` URL, while **Supabase** gets the extension's `chromiumapp.org` URL (step 5). Mixing these up is the most common mistake.

## 5. Configure Supabase Auth (free project)

1. Go to <https://supabase.com/> and create a new project on the **Free** plan. Note the **Project Ref** (the 20-letter part of your project URL, e.g. `abcdefghijklmnop` in `https://abcdefghijklmnop.supabase.co`).
2. In the Supabase Dashboard go to **Authentication → Providers → Google**:
   - Turn **Enable** on.
   - Paste the **Client ID** and **Client Secret** from step 4.
   - Copy the **Callback URL** shown on this page — it should be `https://<YOUR_PROJECT_REF>.supabase.co/auth/v1/callback`. If you did step 4 before step 5, add this URL to your Google OAuth client now.
   - Click **Save**.
3. Go to **Authentication → URL Configuration → Redirect URLs** and click **Add URL**:
   ```
   https://bkileppeceioopopcdgohanmmjllhpfm.chromiumapp.org/
   ```
   That is `https://<EXTENSION_ID>.chromiumapp.org/` for the pinned ID from step 3, **including the trailing slash**. It is the exact redirect URL that `chrome.identity.getRedirectURL()` generates for the extension. Click **Save**.

   Google is the only provider the extension offers. Supabase may still have Email enabled by default for dashboard/account access; that does not affect the extension.

## 6. Put your Supabase URL and anon key into `config.js`

In the Supabase Dashboard go to **Project Settings → API** (or **API Keys**) and copy:

- **Project URL** → `SUPABASE_URL` in `config.js` (e.g. `https://abcdefghijklmnop.supabase.co`)
- **anon / public key** → `SUPABASE_ANON_KEY` in `config.js`

Save `config.js`, then go back to `chrome://extensions` and click the **reload** icon on the Voidless card so the background service worker reads the new file.

> The anon key is safe in client code — it only identifies the project. Row Level Security in the migration is what keeps each user's rows private.

## 7. Test Google sign-in

1. Click the Voidless icon in Chrome's toolbar to open the popup.
2. Click **Sign in with Google** and complete the Google consent screen.
3. The popup should now show **Signed in as your.email@gmail.com**. Closing and reopening the popup keeps you signed in.

If something fails, see **Troubleshooting** below.

## 8. Apply the database migration (when you're ready)

Sign-in does not need any tables, so you can do this later. When you want the `sessions`, `topics`, and `label_overrides` tables:

```bash
# 1. Log in to the Supabase CLI (opens a browser to create a free access token)
npx supabase login

# 2. Connect this folder to your hosted Supabase project
npx supabase link --project-ref <YOUR_PROJECT_REF>

# 3. Apply supabase/migrations/*_shared_base.sql to your project
npx supabase db push --remote
```

You will be asked for your database password (the one you chose when creating the Supabase project). `--remote` is required with Supabase CLI v3 to target your hosted project rather than a local one. Note that this CLI version generates `supabase/config.jsonc` instead of the `config.toml` shown in older tutorials — both are the Supabase config folder.

## Stage 2: active time tracking (local only)

The extension now records how long you spend on each active http(s) tab — stored **only in this browser** (`chrome.storage.local`); nothing is uploaded yet (sync comes in a later stage). After loading or reloading the extension it works immediately. The only optional setting:

- **Idle timeout:** `IDLE_TIMEOUT_MINUTES` in `config.js` (default `3`). A reading session ends that many minutes after your last scroll / mouse-move / typing, and the recorded end time is the moment of that last input — idle minutes are never counted. A playing video counts without any input; pausing restarts the idle countdown from the pause moment.

Your sessions stop on tab switch, navigation, window blur, screen lock, and tab/window close. If Chrome closes (or the background worker stops) mid-session, the session is recovered ending at your **last confirmed activity** — never at the restart time.

New permissions, and why: `tabs` (title/URL of the active tab), `idle` (detect screen lock), `alarms` (the idle timer, which survives the background worker sleeping), plus a content script on http(s) pages that reports only *that* you scrolled/moved/typed and whether a video is playing — it never reads or stores page text.

### Inspect your saved sessions

Finished sessions are stored grouped by day under `sessions:YYYY-MM-DD` keys (newest 20,000 kept — roughly 4–6 MB of the 10 MB local-storage quota). To look at them: go to `chrome://extensions`, click **service worker** on the Voidless card to open its console, and paste:

```js
const all = await chrome.storage.local.get(null);
const sessions = Object.keys(all)
  .filter((k) => k.startsWith('sessions:'))
  .sort()
  .flatMap((k) => all[k]);
console.table(
  sessions.map((s) => ({
    domain: s.domain,
    title: s.title,
    start: new Date(s.start).toLocaleTimeString(),
    end: new Date(s.end).toLocaleTimeString(),
    mins: Math.round((s.end - s.start) / 60000),
    reason: s.reason,
  }))
);
```

End reasons: `idle` (no input for the idle timeout), `tab_switch`, `navigation`, `window_blur`, `locked`, `tab_closed`, `window_closed`, `restart_recovery` (browser/worker restarted mid-session; end = last confirmed activity).

## Stage 3: labeling, topics, and (optional) AI

Sessions now get a label — **productive**, **neutral**, or **distracting** — judged against the topics you choose. Everything still lives only in this browser; nothing syncs yet.

In the popup:

- **Standing topics** — your long-term interests. Give each a name and search words (e.g. name `Programming`, words `javascript, coding, python`).
- **Today's topics** — tick which standing topics are active today (today's "goals"), and/or add **one-off words** that only apply to today (they vanish tomorrow).
- **Today's sessions** — each finished session shows its duration, its label, and a small source tag (`correction` = you fixed it, `rule` = built-in rule, `cache`/`ai`, `pending` = waiting for AI). The three buttons set the label; your choice is remembered for that site (`www.`/`m.` variants count as the same site; other subdomains are separate) — or, on YouTube, **for that channel only** — and past sessions from the same site/channel are relabeled too.

How a label is decided, in order: your corrections → built-in rules (topic-word match in the title/URL; known dev/learning sites like GitHub/Stack Overflow/MDN count as productive while a topic is active; known entertainment/social sites count as distracting when nothing matches) → cached AI answers → AI. A YouTube video is only ever "productive" when it matches an active topic or you corrected its channel; otherwise the AI (or neutral, when signed out / AI unavailable) decides between distracting and neutral. Signed out still gives you corrections, rules, and cache — only AI is skipped.

### Optional: enable AI labeling (free tier, ~5 minutes)

AI runs in a Supabase **Edge Function** so the API key stays on the server — never in the extension, never in git. Only signed-in users can call it.

1. Go to [Google AI Studio](https://aistudio.google.com/) → **Get API key** → create a key. The free tier needs no billing card; Flash-Lite-class models are reported at roughly **500 requests/day** free (limits change — check the model page in AI Studio; the quota resets at midnight Pacific). If your key's model was renamed, see the `GEMINI_MODEL` note below.
2. Store the key as a Supabase secret (once — `login`/`link` from step 8 if you haven't yet):
   ```bash
   npx supabase secrets set GEMINI_API_KEY=YOUR_KEY_HERE
   ```
3. Deploy the function committed in this repo:
   ```bash
   npx supabase functions deploy label-session
   ```
4. Test: sign in to the extension, browse a site that no rule covers for a minute, end the session (switch tab), then open the popup — that session's source tag should read `ai` (later visits show `cache`).

Notes:

- The function only ever receives the **domain, page title, active topic names, and search words** — never the full URL and never page text.
- Wrong/renamed model? Change it without touching code: `npx supabase secrets set GEMINI_MODEL=<model-id-from-ai-studio>`. To swap providers entirely, edit `supabase/functions/label-session/index.ts` (the provider call is one isolated block) and redeploy.
- If AI is unavailable (not deployed, quota spent, offline), labels simply stay `neutral`/`pending` and are retried next time you open the popup while signed in (max 20 AI calls per open).

---

## Troubleshooting

| What you see | Likely fix |
|---|---|
| `redirect_uri_mismatch` from Google | In Google Cloud, the Authorized redirect URI must be exactly `https://<YOUR_PROJECT_REF>.supabase.co/auth/v1/callback`. |
| "Redirect URL not allowed" / 400 from Supabase | In Supabase → Authentication → URL Configuration, add `https://bkileppeceioopopcdgohanmmjllhpfm.chromiumapp.org/` exactly, with the trailing slash. |
| "Authorization page could not be loaded" | Check that Google is enabled in Supabase with the correct Client ID/Secret, and reload the extension after editing `config.js`. |
| Sign-in window closes immediately | Check the ID on the `chrome://extensions` card is `bkileppeceioopopcdgohanmmjllhpfm` and that the `"key"` field is still in `manifest.json`; update the Supabase Redirect URL if it differs. |
| Extension fails to load with a `config.js` error | Run `cp config.example.js config.js` in the project folder. |
| Using Microsoft Edge | Use `edge://extensions` instead of `chrome://extensions` everywhere in this guide. Same pinned ID (`bkileppeceioopopcdgohanmmjllhpfm`) and same redirect URLs — no extra setup. Tracked sessions are stored per browser until sync arrives, so Edge data will not show up in Chrome yet. |
