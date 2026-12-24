-- Lifetime academy catalogue: Foundation, Market Mastery, Advanced Strategy.
-- Safe to re-run.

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
