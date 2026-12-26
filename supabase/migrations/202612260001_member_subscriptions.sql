-- 골드로또 회원 이용권 테이블
-- 반복 실행해도 기존 데이터는 삭제하지 않습니다.
create table if not exists public.member_subscriptions (
  user_id uuid primary key references auth.users(id) on delete cascade,
  tier text not null check (tier in ('beginner','middle','advanced')),
  starts_at timestamptz not null,
  expires_at timestamptz not null,
  updated_by uuid null references auth.users(id) on delete set null,
  updated_at timestamptz not null default now(),
  constraint member_subscriptions_valid_period check (expires_at > starts_at)
);

create index if not exists member_subscriptions_expires_at_idx
  on public.member_subscriptions (expires_at);

alter table public.member_subscriptions enable row level security;
grant select on public.member_subscriptions to authenticated;

drop policy if exists "Members can read their own subscription" on public.member_subscriptions;
create policy "Members can read their own subscription"
  on public.member_subscriptions
  for select
  to authenticated
  using (auth.uid() = user_id);

-- 회원권 쓰기/수정은 관리자 Edge Function의 서버 권한으로만 처리합니다.
