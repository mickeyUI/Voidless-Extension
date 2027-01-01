// settings.js — optional local configuration loader (Stage 1 fix, revisited
// after the Stage 4 merge: "the popup is stuck on Loading… and nothing works").
//
// ROOT CAUSE THIS FILE FIXES: config.js is deliberately gitignored (it holds
// the user's own Supabase project URL/anon key), so a fresh clone/download of
// the repo does NOT contain it. Every module used to statically
// `import ... from './config.js'`, and a missing static dependency aborts the
// ENTIRE ES-module graph before a single line runs — popup stuck on
// "Loading…", dead buttons, background worker never starts, no tracking.
// That is why the extension must never statically import config.js again.
//
// HOW IT WORKS NOW: this module holds mutable `settings` with safe defaults
// (no Supabase configured, 3-minute idle timeout). loadLocalSettings()
// dynamically imports './config.js' at runtime and overlays whatever it
// exports; a missing/broken config.js is caught and simply leaves the
// defaults in place. Other modules import { settings } and READ it at call
// time (never snapshot it at import time), so the async overlay is seen by
// everyone. Local features (tracking, topics, labels, score, daily log)
// work with the defaults alone — Supabase-backed features (sign-in, sync,
// AI labeling) enable themselves once a real config.js exists.
//
// Copy config.example.js to config.js and fill in your Supabase values to
// turn those features on. The anon key is a publishable project identifier,
// not a secret (Row Level Security protects the data) — see config.example.js.

// Mutable settings object. Importers must read properties at call time!
// (Snapshotting `const URL = settings.SUPABASE_URL` at import time would
// capture the empty defaults before loadLocalSettings() has run.)
export const settings = {
  SUPABASE_URL: '',
  SUPABASE_ANON_KEY: '',
  IDLE_TIMEOUT_MINUTES: 3,
};

// Cached so repeated calls (every REST/AI request) import at most once.
let loadPromise = null;

// Overlay config.js (if present) onto `settings`. Never throws: missing or
// malformed config simply means "local-only mode with defaults".
export function loadLocalSettings() {
  if (loadPromise) return loadPromise;
  loadPromise = (async () => {
    try {
      // Dynamic import is the whole point: a missing file rejects here
      // instead of aborting the module graph at load time.
      const local = await import('./config.js');
      if (typeof local.SUPABASE_URL === 'string') {
        // Normalise trailing slashes so `${URL}/auth/...` never doubles them.
        settings.SUPABASE_URL = local.SUPABASE_URL.replace(/\/+$/, '');
      }
      if (typeof local.SUPABASE_ANON_KEY === 'string') {
        settings.SUPABASE_ANON_KEY = local.SUPABASE_ANON_KEY;
      }
      const idle = Number(local.IDLE_TIMEOUT_MINUTES);
      if (Number.isFinite(idle) && idle > 0) settings.IDLE_TIMEOUT_MINUTES = idle;
    } catch {
      // No config.js (fresh clone) or it failed to parse: keep defaults.
      // The browser console may log the failed module fetch — harmless.
    }
    return settings;
  })();
  return loadPromise;
}

// True when both Supabase values are configured (sign-in/sync/AI possible).
export function hasSupabaseConfig() {
  return Boolean(settings.SUPABASE_URL && settings.SUPABASE_ANON_KEY);
}
