-- Gold Lotto manual membership administration
-- Run in Supabase SQL Editor after reviewing the project schema.

create table if not exists public.member_admins (
  user_id uuid primary key references auth.users(id) on delete cascade,
  created_at timestamptz not null default now()
);

create table if not exists public.member_subscriptions (
  user_id uuid primary key references auth.users(id) on delete cascade,
  tier text not null check (tier in ('beginner','middle','advanced')),
  starts_at timestamptz not null,
  expires_at timestamptz not null,
  updated_by uuid not null references auth.users(id),
  updated_at timestamptz not null default now(),
  constraint member_subscriptions_valid_period check (expires_at > starts_at)
);

alter table public.member_subscriptions enable row level security;

drop policy if exists "Members can read own subscription" on public.member_subscriptions;
create policy "Members can read own subscription"
  on public.member_subscriptions for select
  to authenticated
  using (auth.uid() = user_id);

-- No client-side insert/update/delete policies: changes are made only by
-- the member-admin Edge Function using the service role key.
