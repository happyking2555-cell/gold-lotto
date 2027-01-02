-- Gold Lotto: preserve every saved game across tier changes, use one global 100-game
-- quota per member, and skip exact duplicate combinations across all districts.
-- Keep the original request separately because the stored games may be filtered
-- for duplicates; this makes safe retries deterministic.
alter table public.central_generated_batches
  add column if not exists request_payload jsonb;

create or replace function public.gold_lotto_game_key(p_game jsonb)
returns text
language sql
immutable
strict
set search_path = public
as $$
  select string_agg(n::text, ',' order by n)
    from (
      select (value #>> '{}')::integer as n
        from jsonb_array_elements(p_game)
    ) numbers;
$$;

create or replace function public.save_central_generated_batch_v2(
  p_user_id uuid, p_request_id uuid, p_district text, p_method_key text, p_games jsonb
) returns jsonb
language plpgsql
security definer
set search_path = public, auth
as $$
declare
  v_existing public.central_generated_batches%rowtype;
  v_total integer := 0;
  v_game jsonb;
  v_count integer;
  v_distinct_count integer;
  v_method public.central_generation_methods%rowtype;
  v_filtered_games jsonb := '[]'::jsonb;
  v_duplicate_count integer := 0;
  v_key text;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception '서버 저장 요청만 허용됩니다.' using errcode = '42501';
  end if;
  if p_user_id is null or p_request_id is null then
    raise exception '회원 및 요청 식별자가 필요합니다.' using errcode = '22023';
  end if;
  if p_district is null or p_district not in ('east','west','south','north') then
    raise exception '구역 값이 올바르지 않습니다.' using errcode = '22023';
  end if;
  select * into v_method
    from public.central_generation_methods
   where method_key = p_method_key and active = true
     and array_position(array['east','west','south','north'], district)
         <= array_position(array['east','west','south','north'], p_district);
  if not found then
    raise exception '해당 구역에서 사용할 수 없는 생성 방법입니다.' using errcode = '42501';
  end if;
  if p_games is null or jsonb_typeof(p_games) <> 'array'
     or jsonb_array_length(p_games) < 1 or jsonb_array_length(p_games) > 100 then
    raise exception '게임은 1~100개여야 합니다.' using errcode = '22023';
  end if;

  for v_game in select value from jsonb_array_elements(p_games) loop
    if jsonb_typeof(v_game) <> 'array' or jsonb_array_length(v_game) <> 6 then
      raise exception '각 게임은 번호 6개여야 합니다.' using errcode = '22023';
    end if;
    if exists (
      select 1 from jsonb_array_elements(v_game) n(value)
      where jsonb_typeof(n.value) <> 'number'
         or (n.value #>> '{}')::numeric <> trunc((n.value #>> '{}')::numeric)
         or (n.value #>> '{}')::integer < 1 or (n.value #>> '{}')::integer > 45
    ) then raise exception '번호는 1~45의 정수여야 합니다.' using errcode = '22023'; end if;
    select count(*), count(distinct (value #>> '{}')::integer)
      into v_count, v_distinct_count from jsonb_array_elements(v_game);
    if v_count <> 6 or v_distinct_count <> 6 then
      raise exception '한 게임 안에 중복 번호가 있습니다.' using errcode = '22023';
    end if;
  end loop;

  perform pg_advisory_xact_lock(hashtextextended(p_user_id::text, 0));

  -- A retry of a previously accepted request must not insert the same batch twice.
  select * into v_existing from public.central_generated_batches
   where user_id = p_user_id and request_id = p_request_id;
  if found then
    -- Reusing a request ID with different content must never be treated as a
    -- successful retry; otherwise a client could receive a misleading result.
    if v_existing.district <> p_district
       or v_existing.method_key <> p_method_key
       or coalesce(v_existing.request_payload, v_existing.games) <> p_games then
      raise exception '같은 요청 식별자로 다른 내용이 전송되었습니다.' using errcode = '22023';
    end if;
    select coalesce(sum(game_count),0)::integer into v_total
      from public.central_generated_batches where user_id = p_user_id;
    return jsonb_build_object('success',true,'duplicate_retry',true,
      'batch_id',v_existing.id,'saved_games',v_existing.game_count,
      'duplicate_games',0,'member_total_games',v_total,'remaining_games',greatest(0,100-v_total),'limit',100);
  end if;

  -- Keep only combinations not already stored by this member, regardless of district,
  -- and remove duplicates within this same request.
  for v_game in select value from jsonb_array_elements(p_games) loop
    v_key := public.gold_lotto_game_key(v_game);
    if exists (
      select 1
        from public.central_generated_batches b
        cross join lateral jsonb_array_elements(b.games) stored(value)
       where b.user_id = p_user_id
         and public.gold_lotto_game_key(stored.value) = v_key
    ) or exists (
      select 1 from jsonb_array_elements(v_filtered_games) chosen(value)
       where public.gold_lotto_game_key(chosen.value) = v_key
    ) then
      v_duplicate_count := v_duplicate_count + 1;
    else
      v_filtered_games := v_filtered_games || jsonb_build_array(v_game);
    end if;
  end loop;

  select coalesce(sum(game_count),0)::integer into v_total
    from public.central_generated_batches where user_id = p_user_id;
  if v_total + jsonb_array_length(v_filtered_games) > 100 then
    raise exception '회원 1명당 중앙 저장 한도는 100게임입니다. 현재 %게임, 남은 공간 %게임입니다.',
      v_total, greatest(0,100-v_total) using errcode = '54000';
  end if;

  if jsonb_array_length(v_filtered_games) > 0 then
    insert into public.central_generated_batches(user_id,request_id,district,method_key,method_label,games,game_count,request_payload)
    values(p_user_id,p_request_id,p_district,p_method_key,v_method.method_label,
      v_filtered_games,jsonb_array_length(v_filtered_games),p_games)
    returning * into v_existing;
  end if;

  return jsonb_build_object('success',true,'duplicate_retry',false,
    'batch_id',v_existing.id,'saved_games',jsonb_array_length(v_filtered_games),
    'duplicate_games',v_duplicate_count,
    'member_total_games',v_total+jsonb_array_length(v_filtered_games),
    'remaining_games',greatest(0,100-v_total-jsonb_array_length(v_filtered_games)),'limit',100);
end;
$$;

revoke all on function public.gold_lotto_game_key(jsonb) from public, anon, authenticated;
grant execute on function public.gold_lotto_game_key(jsonb) to service_role;
revoke all on function public.save_central_generated_batch_v2(uuid,uuid,text,text,jsonb) from public,anon,authenticated;
grant execute on function public.save_central_generated_batch_v2(uuid,uuid,text,text,jsonb) to service_role;


-- Delete one selected game from a batch without disturbing the other saved games.
create or replace function public.delete_central_generated_game_v1(
  p_user_id uuid, p_batch_id uuid, p_game_index integer
) returns jsonb
language plpgsql
security definer
set search_path = public, auth
as $$
declare
  v_batch public.central_generated_batches%rowtype;
  v_games jsonb;
  v_total integer;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception '서버 삭제 요청만 허용됩니다.' using errcode = '42501';
  end if;
  if p_user_id is null or p_batch_id is null or p_game_index is null or p_game_index < 0 then
    raise exception '삭제할 번호를 확인해 주세요.' using errcode = '22023';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(p_user_id::text, 0));
  select * into v_batch from public.central_generated_batches
   where id = p_batch_id and user_id = p_user_id for update;
  if not found then raise exception '저장 묶음을 찾지 못했습니다.' using errcode = 'P0002'; end if;
  if p_game_index >= jsonb_array_length(v_batch.games) then
    raise exception '선택한 번호가 목록에 없습니다.' using errcode = '22023';
  end if;
  select coalesce(jsonb_agg(value order by ord), '[]'::jsonb)
    into v_games
    from jsonb_array_elements(v_batch.games) with ordinality as items(value, ord)
   where ord - 1 <> p_game_index;
  if jsonb_array_length(v_games) = 0 then
    delete from public.central_generated_batches where id = p_batch_id and user_id = p_user_id;
  else
    update public.central_generated_batches
       set games = v_games, game_count = jsonb_array_length(v_games)
     where id = p_batch_id and user_id = p_user_id;
  end if;
  select coalesce(sum(game_count),0)::integer into v_total
    from public.central_generated_batches where user_id = p_user_id;
  return jsonb_build_object('success',true,'member_total_games',v_total,
    'remaining_games',greatest(0,100-v_total),'limit',100);
end;
$$;
revoke all on function public.delete_central_generated_game_v1(uuid,uuid,integer) from public,anon,authenticated;
grant execute on function public.delete_central_generated_game_v1(uuid,uuid,integer) to service_role;
