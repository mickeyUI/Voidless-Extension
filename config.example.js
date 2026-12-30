// config.example.js — COMMITTED TEMPLATE.
//
// Copy this file to config.js and replace the two placeholders with the values
// from your own Supabase project (Dashboard -> Project Settings -> API).
// config.js is listed in .gitignore so your project details stay on this
// machine and are never committed to Git.
//
// Why is it safe to put the anon key inside a Chrome extension?
// The anon key (also called the publishable key) only identifies your Supabase
// project; it is designed to ship in client apps and is NOT a secret. What
// actually protects your users' data is Row Level Security (RLS) on the tables.
// Never put the service_role key in extension code — that key bypasses RLS.

export const SUPABASE_URL = 'https://YOUR_PROJECT_REF.supabase.co';
export const SUPABASE_ANON_KEY = 'YOUR_SUPABASE_ANON_KEY';

// Stage 2 — active time tracking.
// How long you may go without scrolling / moving the mouse / typing before a
// reading session ends. The session ends at your LAST input, so the idle
// minutes themselves are never counted. A playing video counts without any
// input and is not affected by this setting.
// If this line is missing from your config.js, the tracker defaults to 3.
export const IDLE_TIMEOUT_MINUTES = 3;
