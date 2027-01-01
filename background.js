// background.js — Manifest V3 service worker.
// It owns Google sign-in and the saved session so the popup can stay tiny and
// can be closed while the Google sign-in window is open without cancelling OAuth.
// Everything is event-driven: no setInterval, no polling, no always-running loops.

// Settings are read LIVE from settings.js (see its header): config.js is an
// optional gitignored override that may not exist in a fresh clone, and
// statically importing it here used to abort this entire worker (and the
// popup's module graph) at load — "popup stuck on Loading…".
import { hasSupabaseConfig, loadLocalSettings, settings } from './settings.js';
import { initTracker } from './tracker.js';
// Stage 4: the offline-first sync engine (sync.js). It registers its own
// alarm/message listeners; we only start it here and poke it after sign-in.
import { initSync, triggerSyncNow } from './sync.js';

// Kick off the optional config.js overlay (cached; missing file = defaults).
// Not awaited: tracker/sync read `settings` live at call time, and every
// network path additionally awaits loadLocalSettings() before building URLs,
// so a slow/absent config can never block local tracking from starting.
loadLocalSettings().catch(() => {});

// Stage 2: start the local active-time tracker. It registers its own Chrome
// event listeners (tabs, windows, idle, alarms, content-script messages) and
// reconciles any session left open by a previous worker/browser lifetime.
// Sign-in above is unaffected: tracking is local-only for now and runs
// whether or not the user is signed in.
initTracker();

// Stage 4: start background sync (30-minute periodic backstop, retry
// backoff, online trigger, and VOIDLESS_SYNC_NOW messages from the popup /
// daily log). Signed-out or offline, every run is a harmless no-op and
// local tracking (above) is completely unaffected.
initSync();

// Key used to store the Supabase session in this extension's private Chrome storage.
const SESSION_KEY = 'supabaseSession';

// Thin helper for Supabase Auth REST calls.
// `apikey` identifies the project; `Authorization` identifies the signed-in user.
async function supabaseFetch(path, { method = 'GET', body, accessToken } = {}) {
  await loadLocalSettings(); // overlay config.js once, before building URLs
  const headers = {
    apikey: settings.SUPABASE_ANON_KEY,
    'Content-Type': 'application/json',
  };
  if (accessToken) {
    headers.Authorization = `Bearer ${accessToken}`;
  }

  const response = await fetch(`${settings.SUPABASE_URL}${path}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });

  // Supabase Auth replies with JSON on both success and failure.
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(
      data.error_description || data.msg || data.error || `Supabase request failed (${response.status})`
    );
  }
  return data;
}

// Reads the saved session (or null when the user has never signed in).
async function getStoredSession() {
  const { [SESSION_KEY]: session } = await chrome.storage.local.get(SESSION_KEY);
  return session || null;
}

// Persists the session across popup closes and browser restarts.
async function saveSession(session) {
  await chrome.storage.local.set({ [SESSION_KEY]: session });
}

// Drops the session, e.g. when the refresh token is no longer valid.
async function clearSession() {
  await chrome.storage.local.remove(SESSION_KEY);
}

// Returns the signed-in email, refreshing the short-lived access token only
// when it is close to expiring. Refresh is on demand, never on a timer.
async function getSession() {
  const session = await getStoredSession();
  if (!session || !session.email) {
    return { email: null };
  }

  // expiresAt is in milliseconds since epoch; refresh 60 seconds early.
  if (session.expiresAt > Date.now() + 60_000) {
    return { email: session.email };
  }

  // No config.js (local-only mode): nothing to refresh against. Report it
  // plainly instead of clearing the session or throwing a fetch TypeError.
  await loadLocalSettings();
  if (!hasSupabaseConfig()) {
    return { email: null, error: 'Supabase is not configured (no config.js) — local tracking still works. See README.' };
  }

  try {
    // Supabase rotates refresh tokens, so we save the replacement if present.
    const data = await supabaseFetch('/auth/v1/token?grant_type=refresh_token', {
      method: 'POST',
      body: { refresh_token: session.refreshToken },
    });
    const updated = {
      accessToken: data.access_token,
      refreshToken: data.refresh_token || session.refreshToken,
      expiresAt: Date.now() + data.expires_in * 1000,
      email: session.email,
      // Stage 4: keep the user id (sync's user_id) across refreshes. Older
      // stored sessions may not have one yet — sync.js fetches and saves it.
      userId: session.userId || null,
    };
    await saveSession(updated);
    return { email: updated.email };
  } catch (error) {
    await clearSession();
    return { email: null, error: error.message };
  }
}

// Runs Supabase's Google OAuth flow inside Chrome's own sign-in window.
async function signIn() {
  // Chrome derives this redirect URL from the extension's ID. It must be added
  // to Supabase -> Authentication -> URL Configuration -> Redirect URLs.
  // Microsoft Edge derives the exact same URL for the same pinned ID, so one
  // registration covers both browsers. This flow also works in Edge because
  // launchWebAuthFlow is standard Chromium — unlike Chrome's getAuthToken API,
  // which Edge does not support and which this extension deliberately avoids.
  const redirectTo = chrome.identity.getRedirectURL();

  // Without config.js there is no Supabase project to sign in to — say so
  // clearly (local tracking/topics/score keep working regardless).
  await loadLocalSettings();
  if (!hasSupabaseConfig()) {
    throw new Error('Sign-in needs config.js — copy config.example.js to config.js and fill in your Supabase URL/anon key (see README). Local tracking works without it.');
  }

  // Supabase brokers the Google sign-in and redirects back to `redirectTo`
  // with session tokens in the URL fragment once Google is done.
  const authorizeUrl = new URL(`${settings.SUPABASE_URL}/auth/v1/authorize`);
  authorizeUrl.searchParams.set('provider', 'google');
  authorizeUrl.searchParams.set('redirect_to', redirectTo);
  // Request a refresh token from Google so sign-in survives access-token expiry.
  authorizeUrl.searchParams.set('access_type', 'offline');
  authorizeUrl.searchParams.set('prompt', 'consent');

  const redirectedUrl = await chrome.identity.launchWebAuthFlow({
    url: authorizeUrl.toString(),
    interactive: true,
  });

  if (!redirectedUrl) {
    throw new Error('Sign-in was cancelled.');
  }

  // Supabase's implicit flow puts the tokens after the `#` in the final URL.
  // That fragment stays in the browser and is never sent to a server.
  const params = new URLSearchParams(new URL(redirectedUrl).hash.slice(1));
  const oauthError = params.get('error_description') || params.get('error');
  if (oauthError) {
    throw new Error(oauthError);
  }

  const accessToken = params.get('access_token');
  const refreshToken = params.get('refresh_token');
  if (!accessToken || !refreshToken) {
    throw new Error('Supabase did not return a session. Check your redirect URLs.');
  }

  // Fetch the user's email from Supabase Auth, then cache it with the tokens
  // so opening the popup later needs no network call at all.
  const user = await supabaseFetch('/auth/v1/user', { accessToken });
  await saveSession({
    accessToken,
    refreshToken,
    expiresAt: Date.now() + Number(params.get('expires_in') || 3600) * 1000,
    email: user.email,
    // Stage 4: remember the Supabase user id alongside the email. Sync needs
    // it as `user_id` on every uploaded row; the email alone is only used
    // for local attribution stamps (record.account).
    userId: user.id || null,
  });

  return { email: user.email };
}

// One message listener handles both popup requests. Returning `true` tells
// Chrome to keep the message channel open until the async promise settles.
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === 'GET_SESSION') {
    getSession().then(sendResponse, (error) => sendResponse({ email: null, error: error.message }));
    return true;
  }
  if (message?.type === 'SIGN_IN') {
    signIn().then(
      (result) => {
        // Stage 4: a fresh sign-in is a sync trigger (uploads anything that
        // accumulated locally, subject to the attribution gate in sync.js).
        // Fire-and-forget: the popup gets its answer immediately.
        if (result?.email) triggerSyncNow('sign-in').catch(() => {});
        sendResponse(result);
      },
      (error) => sendResponse({ email: null, error: error.message })
    );
    return true;
  }
});
