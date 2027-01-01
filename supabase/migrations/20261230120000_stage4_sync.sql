-- Stage 4 (sync) schema additions. Apply with: npx supabase db push --remote
-- The earlier migration (20261230081259_shared_base.sql) is already applied
-- and is deliberately NOT edited; everything below is additive.
--
-- sessions.source keeps its original meaning from the shared schema:
-- extension rows store the page DOMAIN there, Android rows will store the
-- app name. Full URLs are never uploaded or stored, so there is
-- deliberately NO url/domain column here.

alter table public.sessions
  add column if not exists end_reason text,
  add column if not exists label_src text
    check (label_src in ('correction', 'rule', 'cache', 'ai', 'ai-pending')),
  add column if not exists channel text;

comment on column public.sessions.source is
  'Extension rows: the page domain. Android rows: the app name. Never a full URL.';
comment on column public.sessions.end_reason is
  'Why the session ended (idle, tab_switch, navigation, window_blur, locked, ...).';
comment on column public.sessions.label_src is
  'Which pipeline stage decided the label (correction, rule, cache, ai, ai-pending).';
comment on column public.sessions.channel is
  'YouTube channel id/handle for video sessions, when known.';

-- Standing topics sync their search words and deletions (archived instead
-- of hard-deleted, so other devices can learn about the deletion later).
alter table public.topics
  add column if not exists words text[] not null default '{}',
  add column if not exists archived boolean not null default false;

comment on column public.topics.words is
  'Search words for this standing topic. One-off topics are never synced.';
comment on column public.topics.archived is
  'True when the topic was deleted on a device. is_active mirrors only the current day''s local choices.';

-- Label corrections sync as upserts keyed by (user, type, value), so first
-- remove any exact duplicates (keeping the newest row per key), then add
-- the unique index that makes ON CONFLICT ... DO UPDATE work.
delete from public.label_overrides a
using public.label_overrides b
where a.user_id = b.user_id
  and a.match_type = b.match_type
  and a.match_value = b.match_value
  and (a.created_at < b.created_at
       or (a.created_at = b.created_at and a.ctid < b.ctid));

create unique index if not exists label_overrides_user_match_uidx
  on public.label_overrides (user_id, match_type, match_value);
