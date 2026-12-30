// label-session — Supabase Edge Function (Deno) for Stage 3 AI labeling.
//
// WHY THIS EXISTS: the extension must never contain an AI API key (anyone
// with the extension file could extract and abuse it). Instead, the
// extension sends the session facts here with the signed-in user's JWT;
// this function verifies the user, then calls the AI provider with a key
// that lives only on the server (Supabase secrets). Deploy steps: SETUP.md
// "Stage 3" section (`supabase secrets set GEMINI_API_KEY=...`, then
// `supabase functions deploy label-session`).
//
// REQUEST  (POST, JSON):  { domain, title, topics[], searchWords[] }
//   - deliberately NO full URL and no page text: domain + title are enough
//     for the AI to judge, and titles are already stored locally anyway.
// RESPONSE (JSON):        { label: 'productive' | 'neutral' | 'distracting' }
// ERRORS:                 401 when not signed in / bad token, 400 for a
//                         malformed body, 502 when the AI provider fails
//                         (the extension then keeps the label 'neutral'
//                         and retries on the next popup open).
//
// PROVIDER SWAP: everything provider-specific is in the MODEL constant and
// the fetch block below. To move to Groq/OpenAI/etc., change only that
// block (and the secret name). The extension contract does not change.

// @supabase/supabase-js v2 — validates the caller's JWT via auth.getUser().
import { createClient } from 'jsr:@supabase/supabase-js@2';

// Default model: a Flash-Lite class model on Google Gemini's free tier
// (reported ~500 requests/day free — verify current limits in AI Studio;
// they change, and the RPD quota resets at midnight Pacific). Override
// without redeploying code: `supabase secrets set GEMINI_MODEL=<id>`.
const MODEL = Deno.env.get('GEMINI_MODEL') ?? 'gemini-3.5-flash-lite';
const GEMINI_ENDPOINT =
  `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`;

// The only labels the extension understands. Anything else becomes neutral.
const LABELS = ['productive', 'neutral', 'distracting'];

// CORS: the caller is an extension page (origin chrome-extension://<id>).
// `*` is safe here because authentication is the Bearer JWT in the
// Authorization header — no cookies are involved, so no cross-origin
// credential leakage is possible.
const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

// Small JSON responder that always includes the CORS headers (the browser
// extension rejects responses without them — even error ones).
function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
  });
}

// Read a bounded string field from the request body (default '' when absent
// or the wrong type) so a buggy/malicious client can't send megabytes.
function boundedString(value: unknown, maxChars: number): string {
  return typeof value === 'string' ? value.slice(0, maxChars) : '';
}

// Read a bounded list of bounded strings (topics / search words).
function boundedStringList(value: unknown, maxItems: number, maxChars: number): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is string => typeof item === 'string')
    .slice(0, maxItems)
    .map((item) => item.slice(0, maxChars));
}

// The classification prompt. Kept deliberately strict: the model must reply
// with JSON only, so parsing stays trivial and robust. temperature 0 below
// makes answers as reproducible as the provider allows.
function buildPrompt(domain: string, title: string, topics: string[], searchWords: string[]): string {
  return [
    'You classify a browsing session for a productivity tracker.',
    'Labels:',
    '- "productive": clearly helps the user work on their active topics, or is serious learning/work related to them.',
    '- "distracting": entertainment or social scrolling unrelated to the active topics.',
    '- "neutral": anything else — reference material, mixed content, or unclear.',
    '',
    `Active topics: ${topics.length ? topics.join('; ') : '(none chosen today)'}`,
    `Search words: ${searchWords.length ? searchWords.join(', ') : '(none)'}`,
    `Domain: ${domain || '(unknown)'}`,
    `Page title: ${title || '(untitled)'}`,
    '',
    'Reply with JSON only, exactly like: {"label":"productive"}',
  ].join('\n');
}

// Extract the first {...} JSON object from the model's text and read its
// label. Returns null when nothing usable is found (caller maps to neutral).
function parseLabel(text: string): string | null {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try {
    const parsed = JSON.parse(text.slice(start, end + 1)) as { label?: unknown };
    return typeof parsed.label === 'string' && LABELS.includes(parsed.label)
      ? parsed.label
      : null;
  } catch {
    return null;
  }
}

Deno.serve(async (req: Request): Promise<Response> => {
  // Browser preflight (the extension's fetch triggers one due to the
  // Authorization/content-type headers) — answer before anything else.
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }
  if (req.method !== 'POST') {
    return json({ error: 'method not allowed' }, 405);
  }

  // --- 1. Auth: only signed-in users may spend our AI quota ----------------
  // Supabase auto-provides SUPABASE_URL / SUPABASE_ANON_KEY to functions.
  // getUser(jwt) verifies the token really belongs to a user (not just that
  // it parses), which is what stops anonymous quota abuse.
  const authHeader = req.headers.get('Authorization') ?? '';
  const jwt = authHeader.replace(/^Bearer\s+/i, '');
  if (!jwt) return json({ error: 'unauthorized' }, 401);

  const supabase = createClient(
    Deno.env.get('SUPABASE_URL') ?? '',
    Deno.env.get('SUPABASE_ANON_KEY') ?? '',
  );
  const { data, error: authError } = await supabase.auth.getUser(jwt);
  if (authError || !data?.user) return json({ error: 'unauthorized' }, 401);

  // --- 2. Validate the minimal payload (never a full URL) -------------------
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body || typeof body !== 'object') return json({ error: 'invalid body' }, 400);

  const domain = boundedString(body.domain, 200);
  const title = boundedString(body.title, 300);
  const topics = boundedStringList(body.topics, 10, 60);
  const searchWords = boundedStringList(body.searchWords, 40, 50);
  if (!domain && !title) return json({ error: 'domain or title required' }, 400);

  // --- 3. Call the AI provider with the server-side key ----------------------
  const apiKey = Deno.env.get('GEMINI_API_KEY');
  if (!apiKey) return json({ error: 'AI provider not configured' }, 502);

  let upstream: Response;
  try {
    upstream = await fetch(GEMINI_ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify({
        contents: [{ parts: [{ text: buildPrompt(domain, title, topics, searchWords) }] }],
        generationConfig: { temperature: 0 },
      }),
    });
  } catch {
    return json({ error: 'AI provider unreachable' }, 502);
  }
  if (!upstream.ok) {
    // e.g. 429 (free-tier daily quota spent) or 400 (bad model id). The
    // extension treats any non-200 as "try again later" (stays pending).
    return json({ error: 'AI provider failed' }, 502);
  }

  // --- 4. Parse and validate the verdict ------------------------------------
  const payload = (await upstream.json().catch(() => null)) as {
    candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
  } | null;
  const text = payload?.candidates?.[0]?.content?.parts?.[0]?.text ?? '';
  const label = parseLabel(text) ?? 'neutral';
  return json({ label });
});
