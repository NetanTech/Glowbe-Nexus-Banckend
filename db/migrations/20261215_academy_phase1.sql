-- Academy Phase 1: YouTube private access workflow
-- Safe to re-run (IF NOT EXISTS / ADD COLUMN IF NOT EXISTS).

alter table public.academy_courses
  add column if not exists level_rank integer,
  add column if not exists renewal_price numeric(18, 2),
  add column if not exists youtube_playlist_url text not null default '',
  add column if not exists video_ids jsonb not null default '[]'::jsonb;

update public.academy_courses set level_rank = 1 where course_id = 'foundation' and level_rank is null;
update public.academy_courses set level_rank = 2 where course_id = 'market-mastery' and level_rank is null;
update public.academy_courses set level_rank = 3 where course_id = 'advanced-strategy' and level_rank is null;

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

alter table public.purchases
  add column if not exists google_email text,
  add column if not exists access_status text,
  add column if not exists granted_at timestamptz,
  add column if not exists removed_at timestamptz,
  add column if not exists is_renewal boolean not null default false,
  add column if not exists renewal_offer_sent_at timestamptz;

-- Backfill course purchases that already exist as Active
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

insert into public.academy_preview_videos (title, youtube_video_id, sort_order)
select * from (values
  ('What you will learn in Foundation', 'dQw4w9WgXcQ', 1),
  ('Market structure preview', 'dQw4w9WgXcQ', 2)
) as v(title, youtube_video_id, sort_order)
where not exists (select 1 from public.academy_preview_videos limit 1);
