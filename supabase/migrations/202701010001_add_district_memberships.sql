-- 골드로또 동·서·남·북구 회원권 추가
-- 기존 회원권 데이터와 기존 등급은 유지합니다.
alter table public.member_subscriptions
  drop constraint if exists member_subscriptions_tier_check;

alter table public.member_subscriptions
  add constraint member_subscriptions_tier_check
  check (tier in ('beginner','middle','advanced','east','west','south','north'));
