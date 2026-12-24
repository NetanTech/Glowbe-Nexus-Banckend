create table if not exists public.notification_reminders (
  reminder_id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.users (user_id) on delete cascade,
  kind text not null,
  ref text not null,
  reminder_key text not null,
  created_at timestamptz not null default now(),
  unique (user_id, kind, ref, reminder_key)
);
