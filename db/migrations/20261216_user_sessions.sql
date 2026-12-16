create table if not exists public.user_sessions (
  session_id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.users(user_id) on delete cascade,
  user_agent text,
  ip text,
  device_label text not null default 'Unknown device',
  created_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  revoked_at timestamptz
);

create index if not exists user_sessions_user_active_idx
  on public.user_sessions (user_id, last_seen_at desc)
  where revoked_at is null;
