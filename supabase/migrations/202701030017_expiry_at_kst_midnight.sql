-- Normalize existing membership deadlines to the start of their displayed KST expiry date.
-- Preserve the calendar date; only remove any accidental time-of-day component.
update public.member_subscriptions
   set expires_at = (date_trunc('day', expires_at AT TIME ZONE 'Asia/Seoul') AT TIME ZONE 'Asia/Seoul')
 where expires_at is not null
   and expires_at <> (date_trunc('day', expires_at AT TIME ZONE 'Asia/Seoul') AT TIME ZONE 'Asia/Seoul');

update public.member_subscriptions
   set next_expires_at = (date_trunc('day', next_expires_at AT TIME ZONE 'Asia/Seoul') AT TIME ZONE 'Asia/Seoul')
 where next_expires_at is not null
   and next_expires_at <> (date_trunc('day', next_expires_at AT TIME ZONE 'Asia/Seoul') AT TIME ZONE 'Asia/Seoul');

-- Gold Lotto: align server expiry timestamp with KST midnight.
-- The expiry date is inclusive as a displayed date, but access ends at its start:
-- the previous calendar day at 24:00 KST.
-- Gold Lotto: apply one membership fee per approved application.
-- Verified overpayments remain available and are combined with the next verified deposit.
-- District changes do not refund the previous district's fee; all unused verified amounts
-- are member-wide and may be applied to the next requested membership.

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
  v_available_total bigint;
  v_credit bigint;
  v_to_apply bigint;
  v_payment record;
  v_take bigint;
  v_now timestamptz := now();
  v_active boolean := false;
  v_base_expiry timestamptz;
  v_start timestamptz;
  v_expiry timestamptz;
  v_kst timestamp;
  v_target_month timestamp;
  v_day integer;
  v_scheduled boolean := false;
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

  v_fee := case v_request.requested_tier
    when 'east' then 5000
    when 'west' then 10000
    when 'south' then 50000
    when 'north' then 100000
    else null
  end;
  if v_fee is null then
    raise exception '신청 회원권 회비를 확인할 수 없습니다.' using errcode = '22023';
  end if;

  update public.member_payment_requests
     set status = 'verified',
         verified_amount = p_verified_amount,
         verified_by = p_admin_id,
         verified_at = v_now
   where id = p_request_id;

  -- Combine this deposit with every previously verified, unused amount.
  select coalesce(sum(verified_amount - applied_amount), 0)
    into v_available_total
    from public.member_payment_requests
   where user_id = p_user_id
     and status = 'verified';

  -- A request consumes exactly one requested membership fee.
  -- Any excess remains unapplied for the member's next application.
  if v_available_total < v_fee then
    return jsonb_build_object(
      'success', true,
      'applied_months', 0,
      'verified_amount', p_verified_amount,
      'credit_balance', v_available_total,
      'shortfall', v_fee - v_available_total,
      'requested_tier', v_request.requested_tier,
      'insufficient', true
    );
  end if;

  v_to_apply := v_fee;
  for v_payment in
    select id, verified_amount, applied_amount
      from public.member_payment_requests
     where user_id = p_user_id
       and status = 'verified'
       and verified_amount > applied_amount
     order by verified_at, created_at, id
     for update
  loop
    exit when v_to_apply <= 0;
    v_take := least(v_payment.verified_amount - v_payment.applied_amount, v_to_apply);
    update public.member_payment_requests
       set applied_amount = applied_amount + v_take
     where id = v_payment.id;
    v_to_apply := v_to_apply - v_take;
  end loop;

  if v_to_apply <> 0 then
    raise exception '입금 초과액을 회비에 적용하지 못했습니다.' using errcode = '40001';
  end if;

  select * into v_subscription
    from public.member_subscriptions
   where user_id = p_user_id
   for update;

  if found and v_subscription.expires_at is not null and v_subscription.expires_at > v_now then
    v_active := true;
    v_base_expiry := coalesce(v_subscription.next_expires_at, v_subscription.expires_at);
    v_kst := v_base_expiry AT TIME ZONE 'Asia/Seoul';
    v_target_month := date_trunc('month', v_kst) + interval '1 month';
    v_day := least(
      extract(day from v_kst)::integer,
      extract(day from (v_target_month + interval '1 month' - interval '1 day'))::integer
    );
    -- Store expiry at 00:00 KST on the expiry date (previous day 24:00).
    v_expiry := date_trunc('day', v_target_month + make_interval(days => v_day - 1)) AT TIME ZONE 'Asia/Seoul';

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
      v_scheduled := true;
    end if;
  else
    v_start := v_now;
    v_kst := v_start AT TIME ZONE 'Asia/Seoul';
    v_target_month := date_trunc('month', v_kst) + interval '1 month';
    v_day := least(
      extract(day from v_kst)::integer,
      extract(day from (v_target_month + interval '1 month' - interval '1 day'))::integer
    );
    -- Store expiry at 00:00 KST on the expiry date (previous day 24:00).
    v_expiry := date_trunc('day', v_target_month + make_interval(days => v_day - 1)) AT TIME ZONE 'Asia/Seoul';
    insert into public.member_subscriptions(user_id,tier,starts_at,expires_at,updated_by,updated_at,
      next_tier,next_starts_at,next_expires_at)
    values(p_user_id,v_request.requested_tier,v_start,v_expiry,p_admin_id,v_now,null,null,null)
    on conflict (user_id) do update
      set tier = excluded.tier, starts_at = excluded.starts_at, expires_at = excluded.expires_at,
          updated_by = excluded.updated_by, updated_at = excluded.updated_at,
          next_tier = null, next_starts_at = null, next_expires_at = null;
  end if;

  select coalesce(sum(verified_amount - applied_amount), 0)
    into v_credit
    from public.member_payment_requests
   where user_id = p_user_id
     and status = 'verified';

  return jsonb_build_object(
    'success', true,
    'applied_months', 1,
    'verified_amount', p_verified_amount,
    'credit_balance', v_credit,
    'requested_tier', v_request.requested_tier,
    'starts_at', v_start,
    'expires_at', v_expiry,
    'scheduled_tier_change', v_scheduled
  );
end;
$$;

revoke all on function public.admin_apply_member_payment(uuid,uuid,bigint,uuid) from public, anon, authenticated;
grant execute on function public.admin_apply_member_payment(uuid,uuid,bigint,uuid) to service_role;
