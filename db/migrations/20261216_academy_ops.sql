-- Academy ops: daily job marker, admin-set manager email, hide placeholder previews.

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

update public.academy_preview_videos
set active = false, updated_at = now()
where youtube_video_id = 'dQw4w9WgXcQ'
  and active = true;
