-- Gold Lotto: verified member payments, carry-forward credits, and scheduled tier changes.
-- All payment amounts are KRW. Members can submit requests; only the admin Edge Function
-- can verify deposits and apply credits through service-role-only RPCs.

alter table public.member_subscriptions
  add column if not exists next_tier text,
  add column if not exists next_starts_at timestamptz,
  add column if not exists next_expires_at timestamptz;

alter table public.member_subscriptions
  drop constraint if exists member_subscriptions_next_tier_check;

alter table public.member_subscriptions
  add constraint member_subscriptions_next_tier_check
  check (next_tier is null or next_tier in ('east','west','south','north'));

create table if not exists public.member_payment_requests (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references auth.users(id) on delete set null,
  requested_tier text not null check (requested_tier in ('east','west','south','north')),
  requested_period text not null check (requested_period in ('east_month','west_month','south_month','north_month')),
  declared_amount bigint not null check (declared_amount > 0),
  depositor_name text not null check (length(trim(depositor_name)) between 1 and 80),
  submitted_at timestamptz not null default now(),
  status text not null default 'pending' check (status in ('pending','verified','rejected')),
  verified_amount bigint,
  verified_by uuid references auth.users(id) on delete set null,
  verified_at timestamptz,
  applied_amount bigint not null default 0 check (applied_amount >= 0),
  created_at timestamptz not null default now(),
  constraint member_payment_requests_period_matches_tier
    check (requested_period = requested_tier || '_month'),
  constraint member_payment_requests_verified_amount_check
    check (verified_amount is null or verified_amount >= 0),
  constraint member_payment_requests_applied_amount_check
    check (verified_amount is null or applied_amount <= verified_amount)
);

create unique index if not exists member_payment_requests_one_pending_per_user
  on public.member_payment_requests(user_id) where status = 'pending';
create index if not exists member_payment_requests_user_created_idx
  on public.member_payment_requests(user_id, created_at desc);
create index if not exists member_payment_requests_credit_idx
  on public.member_payment_requests(user_id, status, verified_at, created_at);

alter table public.member_payment_requests enable row level security;
revoke all on public.member_payment_requests from anon, authenticated;
grant all on public.member_payment_requests to service_role;

create or replace function public.admin_apply_member_payment(
  p_user_id uuid,
  p_request_id uuid,
  p_verified_amount bigint,
  p_admin_id uuid
) returns jsonb
language plpgsql
security definer
set search_path = public, auth
as $$
declare
  v_request public.member_payment_requests%rowtype;
  v_subscription public.member_subscriptions%rowtype;
  v_fee bigint;
  v_credit bigint;
  v_months integer;
  v_to_apply bigint;
  v_available bigint;
  v_take bigint;
  v_payment record;
  v_now timestamptz := now();
  v_active boolean := false;
  v_base_expiry timestamptz;
  v_start timestamptz;
  v_expiry timestamptz;
  v_kst timestamp;
  v_target_month timestamp;
  v_day integer;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception '관리자 서버 요청만 허용됩니다.' using errcode = '42501';
  end if;
  if p_user_id is null or p_request_id is null or p_admin_id is null
     or p_verified_amount is null or p_verified_amount <= 0 then
    raise exception '회원, 신청, 확인 입금액 정보가 올바르지 않습니다.' using errcode = '22023';
  end if;

  perform pg_advisory_xact_lock(hashtextextended(p_user_id::text, 0));

  select * into v_request
    from public.member_payment_requests
   where id = p_request_id and user_id = p_user_id
   for update;
  if not found then
    raise exception '입금 신청을 찾지 못했습니다.' using errcode = 'P0002';
  end if;
  if v_request.status <> 'pending' then
    raise exception '이미 처리된 입금 신청입니다.' using errcode = '23505';
  end if;

  update public.member_payment_requests
     set status = 'verified',
         verified_amount = p_verified_amount,
         verified_by = p_admin_id,
         verified_at = v_now
   where id = p_request_id;

  v_fee := case v_request.requested_tier
    when 'east' then 5000 when 'west' then 10000
    when 'south' then 50000 when 'north' then 100000
  end;

  select coalesce(sum(verified_amount - applied_amount),0)
    into v_credit
    from public.member_payment_requests
   where user_id = p_user_id and status = 'verified'
     /* carry forward all verified unused member credit across tier changes */;

  v_months := floor(v_credit / v_fee)::integer;
  if v_months < 1 then
    return jsonb_build_object(
      'success', true, 'applied_months', 0, 'verified_amount', p_verified_amount,
      'credit_balance', v_credit, 'requested_tier', v_request.requested_tier,
      'insufficient', true
    );
  end if;

  v_to_apply := v_months * v_fee;
  for v_payment in
    select id, verified_amount, applied_amount
      from public.member_payment_requests
     where user_id = p_user_id and status = 'verified'
       /* carry forward all verified unused member credit across tier changes */
       and verified_amount > applied_amount
     order by verified_at, created_at, id
     for update
  loop
    exit when v_to_apply <= 0;
    v_available := v_payment.verified_amount - v_payment.applied_amount;
    v_take := least(v_available, v_to_apply);
    update public.member_payment_requests
       set applied_amount = applied_amount + v_take
     where id = v_payment.id;
    v_to_apply := v_to_apply - v_take;
  end loop;

  select * into v_subscription
    from public.member_subscriptions
   where user_id = p_user_id
   for update;

  if found and v_subscription.expires_at is not null and v_subscription.expires_at > v_now then
    v_active := true;
    v_base_expiry := coalesce(v_subscription.next_expires_at, v_subscription.expires_at);
    v_kst := v_base_expiry + interval '9 hours';
    v_target_month := date_trunc('month', v_kst) + make_interval(months => v_months);
    v_day := least(
      extract(day from v_kst)::integer,
      extract(day from (v_target_month + interval '1 month' - interval '1 day'))::integer
    );
    v_expiry := (v_target_month + make_interval(days => v_day - 1)) - interval '9 hours';

    if v_subscription.next_tier is null and v_subscription.tier = v_request.requested_tier then
      update public.member_subscriptions
         set expires_at = v_expiry, updated_at = v_now
       where user_id = p_user_id;
      v_start := v_subscription.starts_at;
    else
      update public.member_subscriptions
         set next_tier = v_request.requested_tier,
             next_starts_at = coalesce(v_subscription.next_starts_at, v_subscription.expires_at),
             next_expires_at = v_expiry,
             updated_at = v_now
       where user_id = p_user_id;
      v_start := coalesce(v_subscription.next_starts_at, v_subscription.expires_at);
    end if;
  else
    v_start := v_now;
    v_kst := v_start + interval '9 hours';
    v_target_month := date_trunc('month', v_kst) + make_interval(months => v_months);
    v_day := least(
      extract(day from v_kst)::integer,
      extract(day from (v_target_month + interval '1 month - 1 day'))::integer
    );
    v_expiry := (v_target_month + make_interval(days => v_day - 1)) - interval '9 hours';
    insert into public.member_subscriptions(user_id,tier,starts_at,expires_at,updated_by,updated_at,
      next_tier,next_starts_at,next_expires_at)
    values(p_user_id,v_request.requested_tier,v_start,v_expiry,p_admin_id,v_now,null,null,null)
    on conflict (user_id) do update
      set tier = excluded.tier, starts_at = excluded.starts_at, expires_at = excluded.expires_at,
          updated_by = excluded.updated_by, updated_at = excluded.updated_at,
          next_tier = null, next_starts_at = null, next_expires_at = null;
  end if;

  select coalesce(sum(verified_amount - applied_amount),0)
    into v_credit
    from public.member_payment_requests
   where user_id = p_user_id and status = 'verified'
     /* carry forward all verified unused member credit across tier changes */;

  return jsonb_build_object(
    'success', true, 'applied_months', v_months, 'verified_amount', p_verified_amount,
    'credit_balance', v_credit, 'requested_tier', v_request.requested_tier,
    'starts_at', v_start, 'expires_at', v_expiry, 'scheduled_tier_change', v_active and
      (v_subscription.next_tier is not null or v_subscription.tier <> v_request.requested_tier)
  );
end;
$$;

revoke all on function public.admin_apply_member_payment(uuid,uuid,bigint,uuid) from public, anon, authenticated;
grant execute on function public.admin_apply_member_payment(uuid,uuid,bigint,uuid) to service_role;

create or replace function public.get_member_payment_summary(p_user_ids uuid[])
returns table (
  user_id uuid,
  request_id uuid,
  requested_tier text,
  requested_period text,
  declared_amount bigint,
  depositor_name text,
  submitted_at timestamptz,
  payment_status text,
  verified_amount bigint,
  credit_balance bigint
)
language sql
security definer
set search_path = public, auth
as $$
  select ids.user_id,
         latest.id,
         latest.requested_tier,
         latest.requested_period,
         latest.declared_amount,
         latest.depositor_name,
         latest.submitted_at,
         latest.status,
         latest.verified_amount,
         coalesce(credit.balance,0)::bigint
    from unnest(coalesce(p_user_ids, '{}'::uuid[])) as ids(user_id)
    left join lateral (
      select r.id, r.requested_tier, r.requested_period, r.declared_amount,
             r.depositor_name, r.submitted_at, r.status, r.verified_amount
        from public.member_payment_requests r
       where r.user_id = ids.user_id
       order by r.created_at desc, r.id desc
       limit 1
    ) latest on true
    left join lateral (
      select sum(r.verified_amount - r.applied_amount) as balance
        from public.member_payment_requests r
       where r.user_id = ids.user_id and r.status = 'verified'
         /* balance is account-wide across all membership tiers */
    ) credit on true;
$$;

revoke all on function public.get_member_payment_summary(uuid[]) from public, anon, authenticated;
grant execute on function public.get_member_payment_summary(uuid[]) to service_role;
