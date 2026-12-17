create table if not exists public.notifications (
  notification_id uuid primary key default gen_random_uuid(),
  recipient_id uuid not null references public.users (user_id) on delete cascade,
  audience text not null,
  kind text not null,
  category text not null,
  icon text not null,
  title text not null,
  body text not null,
  href text,
  read_at timestamptz,
  created_at timestamptz not null default now()
);

create index if not exists notifications_recipient_idx
  on public.notifications (recipient_id, audience, created_at desc);

create table if not exists public.notification_preferences (
  user_id uuid primary key references public.users (user_id) on delete cascade,
  prefs jsonb not null,
  updated_at timestamptz not null default now()
);
