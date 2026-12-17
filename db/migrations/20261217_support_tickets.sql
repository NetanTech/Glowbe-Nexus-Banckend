create table if not exists public.support_tickets (
  ticket_id uuid primary key default gen_random_uuid(),
  reference text not null unique,
  user_id uuid not null references public.users (user_id),
  subject text not null,
  category text not null,
  status text not null default 'open'
    check (status in ('open', 'in_progress', 'awaiting_user', 'resolved', 'closed')),
  priority text not null default 'normal'
    check (priority in ('high', 'normal', 'low')),
  assignee_id uuid references public.users (user_id),
  assignee_name text,
  related_ref text,
  user_unread boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists support_tickets_user_idx
  on public.support_tickets (user_id, updated_at desc);

create index if not exists support_tickets_status_idx
  on public.support_tickets (status, updated_at desc);

create table if not exists public.support_messages (
  message_id uuid primary key default gen_random_uuid(),
  ticket_id uuid not null references public.support_tickets (ticket_id) on delete cascade,
  author_role text not null check (author_role in ('user', 'agent', 'system')),
  author_id uuid,
  author_name text,
  body text not null,
  attachment_name text,
  attachment_size text,
  created_at timestamptz not null default now()
);

create index if not exists support_messages_ticket_idx
  on public.support_messages (ticket_id, created_at asc);
