alter table public.users add column if not exists display_currency text not null default 'NGN';

update public.users
set display_currency = 'NGN'
where display_currency is null or display_currency not in ('NGN', 'USD');
