alter table public.users add column if not exists password_changed_at timestamptz;
alter table public.users add column if not exists deleted_at timestamptz;

create table if not exists public.payout_accounts (
  payout_account_id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.users (user_id) on delete cascade,
  currency text not null check (currency in ('NGN', 'USD')),
  kind text not null check (kind in ('bank', 'paypal')),
  bank_name text,
  bank_code text,
  account_type text,
  account_name text not null,
  account_last4 text not null,
  details_encrypted text not null,
  is_default boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists payout_accounts_user_id_idx
  on public.payout_accounts (user_id, currency, created_at desc);
