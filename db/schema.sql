create extension if not exists "pgcrypto";

create table if not exists public.users (
  user_id uuid primary key default gen_random_uuid(),
  name text not null,
  email text not null unique,
  password text,
  phone_number text,
  role text not null default 'user' check (role in ('user', 'admin')),
  email_verified boolean not null default false,
  account_status text not null default 'pending'
    check (account_status in ('active', 'suspended', 'banned', 'pending')),
  email_otp text,
  email_otp_expires_at timestamptz,
  reset_otp text,
  reset_otp_expires_at timestamptz,
  token_version integer not null default 0,
  profile_picture text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.users add column if not exists reset_otp_attempts integer not null default 0;
alter table public.users add column if not exists display_currency text not null default 'NGN';
alter table public.users add column if not exists password_changed_at timestamptz;
alter table public.users add column if not exists deleted_at timestamptz;

-- Authenticator app (TOTP) two-factor auth
alter table public.users add column if not exists totp_secret text;
alter table public.users add column if not exists totp_pending_secret text;
alter table public.users add column if not exists totp_enabled boolean not null default false;
alter table public.users add column if not exists totp_enabled_at timestamptz;
alter table public.users add column if not exists backup_code_hashes jsonb not null default '[]'::jsonb;

-- Google OAuth (password may stay null for Google-only accounts)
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

alter table public.users add column if not exists google_id text;
create unique index if not exists users_google_id_uidx on public.users (google_id) where google_id is not null;

-- Identity captured at sign-up (needed to issue the Moniepoint NGN virtual account)
alter table public.users add column if not exists identity_country text;
alter table public.users add column if not exists date_of_birth date;
alter table public.users add column if not exists bvn_hash text;
alter table public.users add column if not exists bvn_last4 text;
alter table public.users add column if not exists identity_submitted_at timestamptz;

create index if not exists users_email_idx on public.users (email);

-- ============================================================
-- Wallets (Glowbe-owned balances; payment providers only fund them)
-- ============================================================
create table if not exists public.wallets (
  wallet_id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.users (user_id) on delete cascade,
  currency text not null check (currency in ('NGN', 'USD')),
  available numeric(18, 2) not null default 0 check (available >= 0),
  locked numeric(18, 2) not null default 0 check (locked >= 0),
  pending numeric(18, 2) not null default 0 check (pending >= 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id, currency)
);

create index if not exists wallets_user_id_idx on public.wallets (user_id);

create table if not exists public.wallet_ledger (
  entry_id uuid primary key default gen_random_uuid(),
  wallet_id uuid not null references public.wallets (wallet_id) on delete cascade,
  user_id uuid not null references public.users (user_id) on delete cascade,
  currency text not null check (currency in ('NGN', 'USD')),
  entry_type text not null check (
    entry_type in ('credit', 'debit', 'lock', 'unlock', 'pending_in', 'pending_out', 'cancel_pending')
  ),
  amount numeric(18, 2) not null check (amount > 0),
  balance_available_after numeric(18, 2) not null,
  balance_locked_after numeric(18, 2) not null,
  balance_pending_after numeric(18, 2) not null,
  reference text not null,
  provider text,
  description text,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  unique (reference, entry_type)
);

create index if not exists wallet_ledger_user_id_idx on public.wallet_ledger (user_id, created_at desc);
create index if not exists wallet_ledger_reference_idx on public.wallet_ledger (reference);

create table if not exists public.payment_intents (
  intent_id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.users (user_id) on delete cascade,
  currency text not null check (currency in ('NGN', 'USD')),
  amount numeric(18, 2) not null check (amount > 0),
  provider text not null check (
    provider in ('paystack', 'flutterwave', 'moniepoint', 'paypal', 'stripe')
  ),
  channel text,
  status text not null default 'pending'
    check (status in ('pending', 'processing', 'success', 'failed', 'abandoned')),
  reference text not null unique,
  provider_reference text,
  authorization_url text,
  metadata jsonb not null default '{}'::jsonb,
  credited_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists payment_intents_user_id_idx on public.payment_intents (user_id, created_at desc);
create index if not exists payment_intents_status_idx on public.payment_intents (status);

-- Dedicated virtual accounts (Moniepoint via Monnify) for NGN bank-transfer funding
create table if not exists public.virtual_accounts (
  virtual_account_id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.users (user_id) on delete cascade,
  provider text not null check (provider in ('moniepoint')),
  currency text not null default 'NGN' check (currency in ('NGN', 'USD')),
  account_reference text not null unique,
  account_number text not null,
  account_name text not null,
  bank_name text not null,
  bank_code text,
  status text not null default 'active' check (status in ('active', 'inactive')),
  provider_payload jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id, provider, currency)
);

create index if not exists virtual_accounts_user_id_idx on public.virtual_accounts (user_id);
create index if not exists virtual_accounts_account_number_idx on public.virtual_accounts (account_number);

-- ============================================================
-- Academy courses + purchases (one-time commerce products)
-- ============================================================
create table if not exists public.academy_courses (
  course_id text primary key,
  title text not null,
  level text not null,
  description text not null,
  badge text not null,
  image_url text,
  price numeric(18, 2) not null check (price > 0),
  currency text not null check (currency in ('NGN', 'USD')),
  access_type text not null check (access_type in ('lifetime', 'days')),
  access_days integer,
  access_url text not null default '',
  link_label text not null default 'Course materials',
  link_host text not null default 'Google Drive',
  active boolean not null default true,
  sort_order integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.purchases (
  purchase_id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.users (user_id) on delete cascade,
  category text not null check (category in ('Courses', 'Mentorship')),
  product_id text not null,
  title text not null,
  badge text,
  currency text not null check (currency in ('NGN', 'USD')),
  amount numeric(18, 2) not null check (amount > 0),
  status text not null default 'Active'
    check (status in ('Active', 'Payment failed', 'Delivering link', 'Call booked', 'Expired', 'Cancelled')),
  reference text not null unique,
  access_url text not null default '',
  link_label text not null default 'Course materials',
  link_host text not null default 'Google Drive',
  plan text,
  paid_with text,
  access_starts_at timestamptz not null default now(),
  access_ends_at timestamptz,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists purchases_user_id_idx on public.purchases (user_id, created_at desc);
create index if not exists purchases_product_idx on public.purchases (user_id, product_id, category);

insert into public.academy_courses (
  course_id, title, level, description, badge, image_url, price, currency,
  access_type, access_days, access_url, link_label, link_host, sort_order
) values
  (
    'foundation',
    'Foundation',
    'Beginner',
    'Master the fundamentals of forex trading, from understanding currency pairs and reading charts to managing risk and developing the right trading mindset.',
    'Course 01',
    '/assets/course-foundation.webp',
    129,
    'USD',
    'lifetime',
    null,
    'https://drive.google.com/drive/folders/foundation-demo',
    'Google Drive folder',
    'Google Drive',
    1
  ),
  (
    'market-mastery',
    'Market Mastery',
    'Intermediate',
    'Build on your foundational knowledge with practical lessons in market structure, multi-timeframe analysis, trade setups, backtesting and risk management.',
    'Course 02',
    '/assets/course-mastery.webp',
    249,
    'USD',
    'lifetime',
    null,
    'https://drive.google.com/drive/folders/1Gx7kQm3VtYpR8sLw2',
    'Google Drive folder',
    'Google Drive',
    2
  ),
  (
    'advanced-strategy',
    'Advanced Strategy',
    'Advanced',
    'Develop a structured trading approach through advanced market analysis, strategy development, trade management, portfolio risk management and performance evaluation.',
    'Course 03',
    '/assets/course-advanced.webp',
    397,
    'USD',
    'lifetime',
    null,
    'https://www.youtube.com/playlist?list=advanced-strategy-demo',
    'YouTube playlist',
    'YouTube',
    3
  )
on conflict (course_id) do update set
  title = excluded.title,
  level = excluded.level,
  description = excluded.description,
  badge = excluded.badge,
  image_url = excluded.image_url,
  price = excluded.price,
  currency = excluded.currency,
  access_type = excluded.access_type,
  access_days = excluded.access_days,
  access_url = excluded.access_url,
  link_label = excluded.link_label,
  link_host = excluded.link_host,
  sort_order = excluded.sort_order,
  updated_at = now();

-- ============================================================
-- Mentorship (PRD: pay → community link; Private = $50 consult → Calendly)
-- ============================================================
create table if not exists public.mentorship_tiers (
  tier_id text primary key,
  name text not null,
  billing text not null check (billing in ('monthly', 'application')),
  price numeric(18, 2),
  currency text not null default 'USD' check (currency in ('NGN', 'USD')),
  consultation_fee numeric(18, 2),
  access_url text not null default '',
  calendly_url text not null default '',
  link_label text not null default 'Community invite',
  link_host text not null default 'WhatsApp',
  benefits jsonb not null default '[]'::jsonb,
  published boolean not null default true,
  sort_order integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.subscriptions (
  subscription_id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.users (user_id) on delete cascade,
  tier_id text not null references public.mentorship_tiers (tier_id),
  purchase_id uuid references public.purchases (purchase_id) on delete set null,
  status text not null default 'active'
    check (status in ('active', 'failed', 'cancelled')),
  amount numeric(18, 2) not null check (amount > 0),
  currency text not null check (currency in ('NGN', 'USD')),
  reference text not null unique,
  current_period_start timestamptz not null default now(),
  current_period_end timestamptz not null,
  cancel_at_period_end boolean not null default false,
  next_charge_at timestamptz,
  failed_at timestamptz,
  member_since timestamptz not null default now(),
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id, tier_id)
);

create index if not exists subscriptions_user_id_idx on public.subscriptions (user_id);

create table if not exists public.mentorship_applications (
  application_id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.users (user_id) on delete cascade,
  full_name text not null,
  email text not null,
  phone text not null,
  professional_level text not null,
  experience text not null,
  capital_range text not null,
  goals text not null,
  availability text not null,
  consultation_fee numeric(18, 2) not null,
  currency text not null default 'USD',
  status text not null default 'pending'
    check (status in ('pending', 'booked', 'converted', 'declined')),
  payment_reference text not null unique,
  purchase_id uuid references public.purchases (purchase_id) on delete set null,
  calendly_url text not null default '',
  agreed_price numeric(18, 2),
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists mentorship_applications_user_id_idx on public.mentorship_applications (user_id);

insert into public.mentorship_tiers (
  tier_id, name, billing, price, currency, consultation_fee,
  access_url, calendly_url, link_label, link_host, benefits, sort_order
) values
  (
    'group',
    'Group Mentorship',
    'monthly',
    99,
    'USD',
    null,
    'https://chat.whatsapp.com/KxP9aL2mQ7vR',
    '',
    'WhatsApp community',
    'WhatsApp',
    '["Monthly subscription","Access to the designated mentorship community","Purchase and subscription status in your account"]'::jsonb,
    1
  ),
  (
    'premium',
    'Premium Mentorship',
    'monthly',
    199,
    'USD',
    null,
    'https://chat.whatsapp.com/PremiumGlowbeDemo',
    '',
    'WhatsApp community',
    'WhatsApp',
    '["Monthly subscription","Access to the designated mentorship community","Purchase and subscription status in your account"]'::jsonb,
    2
  ),
  (
    'private',
    'Private Mentorship',
    'application',
    null,
    'USD',
    50,
    '',
    'https://calendly.com/glowbe-nexus/private-consult',
    'Calendly booking',
    'Calendly',
    '["$50 non-refundable consultation","Custom private mentorship after conversion","Calendly scheduling link after payment"]'::jsonb,
    3
  )
on conflict (tier_id) do update set
  name = excluded.name,
  billing = excluded.billing,
  price = excluded.price,
  currency = excluded.currency,
  consultation_fee = excluded.consultation_fee,
  access_url = excluded.access_url,
  calendly_url = excluded.calendly_url,
  link_label = excluded.link_label,
  link_host = excluded.link_host,
  benefits = excluded.benefits,
  sort_order = excluded.sort_order,
  updated_at = now();

-- ============================================================
-- Investments (principal locked from wallet until maturity / early exit)
-- ============================================================
create table if not exists public.investments (
  investment_id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.users (user_id) on delete cascade,
  reference text not null unique,
  portfolio_id text not null,
  portfolio_name text not null,
  currency text not null check (currency in ('NGN', 'USD')),
  principal numeric(18, 2) not null check (principal > 0),
  rate numeric(8, 4) not null check (rate > 0),
  tenure_years integer not null check (tenure_years between 1 and 10),
  projected_maturity numeric(18, 2) not null check (projected_maturity > 0),
  status text not null default 'active'
    check (status in ('active', 'notice', 'matured', 'cancelled')),
  starts_at date not null default (current_date),
  matures_at date not null,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists investments_user_id_idx on public.investments (user_id, created_at desc);
create index if not exists investments_status_idx on public.investments (status);


-- ============================================================
-- Academy Phase 1 (YouTube access workflow)
-- ============================================================
alter table public.academy_courses
  add column if not exists level_rank integer,
  add column if not exists renewal_price numeric(18, 2),
  add column if not exists youtube_playlist_url text not null default '',
  add column if not exists video_ids jsonb not null default '[]'::jsonb;

update public.academy_courses set level_rank = 1 where course_id = 'foundation' and (level_rank is null);
update public.academy_courses set level_rank = 2 where course_id = 'market-mastery' and (level_rank is null);
update public.academy_courses set level_rank = 3 where course_id = 'advanced-strategy' and (level_rank is null);

update public.academy_courses
set
  currency = 'USD',
  price = case when currency = 'NGN' then 249 else price end,
  renewal_price = coalesce(renewal_price, case course_id
    when 'foundation' then 39
    when 'market-mastery' then 79
    when 'advanced-strategy' then 149
    else null
  end),
  youtube_playlist_url = case
    when youtube_playlist_url = '' and access_url like '%youtube.com%' then access_url
    else youtube_playlist_url
  end,
  link_host = 'YouTube',
  link_label = 'YouTube playlist',
  updated_at = now()
where course_id in ('foundation', 'market-mastery', 'advanced-strategy');

alter table public.academy_courses
  add column if not exists features jsonb not null default '[]'::jsonb;

update public.academy_courses
set
  level = 'Beginner',
  description = 'Master the fundamentals of forex trading, from understanding currency pairs and reading charts to managing risk and developing the right trading mindset.',
  price = 129,
  currency = 'USD',
  access_type = 'lifetime',
  access_days = null,
  features = '["Forex fundamentals","Trading terminology","Chart analysis","Risk management","Trading psychology"]'::jsonb,
  updated_at = now()
where course_id = 'foundation';

update public.academy_courses
set
  level = 'Intermediate',
  description = 'Build on your foundational knowledge with practical lessons in market structure, multi-timeframe analysis, trade setups, backtesting and risk management.',
  price = 249,
  currency = 'USD',
  access_type = 'lifetime',
  access_days = null,
  features = '["Everything in Foundation","Market structure","Multi-timeframe analysis","Trade setups","Strategy backtesting","Risk management"]'::jsonb,
  updated_at = now()
where course_id = 'market-mastery';

update public.academy_courses
set
  level = 'Advanced',
  description = 'Develop a structured trading approach through advanced market analysis, strategy development, trade management, portfolio risk management and performance evaluation.',
  price = 397,
  currency = 'USD',
  access_type = 'lifetime',
  access_days = null,
  features = '["Everything in Foundation","Everything in Market Mastery","Advanced market analysis","Strategy development","Portfolio risk management","Drawdown management","Performance analytics"]'::jsonb,
  updated_at = now()
where course_id = 'advanced-strategy';

alter table public.purchases
  add column if not exists google_email text,
  add column if not exists access_status text,
  add column if not exists granted_at timestamptz,
  add column if not exists removed_at timestamptz,
  add column if not exists is_renewal boolean not null default false,
  add column if not exists renewal_offer_sent_at timestamptz;

update public.purchases
set access_status = case
  when status = 'Expired' then 'expired'
  when status = 'Cancelled' then 'removed'
  when status = 'Delivering link' then 'pending'
  else 'granted'
end
where category = 'Courses' and access_status is null;

create index if not exists purchases_access_status_idx
  on public.purchases (category, access_status, access_ends_at);

create table if not exists public.academy_preview_videos (
  preview_id uuid primary key default gen_random_uuid(),
  title text not null,
  youtube_video_id text not null,
  sort_order integer not null default 0,
  active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

insert into public.academy_preview_videos (title, youtube_video_id, sort_order, active)
select * from (values
  ('What you will learn in Foundation', 'dQw4w9WgXcQ', 1, false),
  ('Market structure preview', 'dQw4w9WgXcQ', 2, false)
) as v(title, youtube_video_id, sort_order, active)
where not exists (select 1 from public.academy_preview_videos limit 1);

update public.academy_preview_videos
set active = false, updated_at = now()
where youtube_video_id = 'dQw4w9WgXcQ'
  and active = true;

create table if not exists public.app_job_runs (
  job_name text primary key,
  last_run_on date not null,
  last_run_at timestamptz not null default now()
);

create table if not exists public.academy_settings (
  key text primary key,
  value text not null default '',
  updated_at timestamptz not null default now()
);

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

create table if not exists public.notification_reminders (
  reminder_id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.users (user_id) on delete cascade,
  kind text not null,
  ref text not null,
  reminder_key text not null,
  created_at timestamptz not null default now(),
  unique (user_id, kind, ref, reminder_key)
);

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

