create table public.sessions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  device text not null check (device in ('extension', 'android')),
  source text not null,
  title text,
  label text not null check (label in ('productive', 'neutral', 'distracting')),
  topic text,
  start_time timestamptz not null,
  end_time timestamptz not null,
  created_at timestamptz not null default now(),
  check (end_time >= start_time)
);
create table public.topics (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  name text not null,
  is_active boolean not null default true,
  created_at timestamptz not null default now()
);
create table public.label_overrides (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  match_type text not null check (match_type in ('domain', 'channel', 'app')),
  match_value text not null,
  label text not null check (label in ('productive', 'neutral', 'distracting')),
  created_at timestamptz not null default now()
);
create index on public.sessions (user_id, start_time);
create index on public.topics (user_id);
create index on public.label_overrides (user_id);
alter table public.sessions enable row level security;
alter table public.topics enable row level security;
alter table public.label_overrides enable row level security;
create policy "own sessions" on public.sessions for all to authenticated
  using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
create policy "own topics" on public.topics for all to authenticated
  using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
create policy "own overrides" on public.label_overrides for all to authenticated
  using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
grant select, insert, update, delete
  on public.sessions, public.topics, public.label_overrides to authenticated;
