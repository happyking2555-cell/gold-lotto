-- Gold Lotto: replace duplicate combinations with the newest district/method metadata.
-- Save what fits under the global 100-game quota and return overflow unchanged.
alter table public.central_generated_batches
  add column if not exists response_payload jsonb;

-- Persist every completed request, including requests that save zero games.
-- This makes retries deterministic even when the 100-game quota was full.
create table if not exists public.central_save_requests (
  user_id uuid not null references auth.users(id) on delete cascade,
  request_id uuid not null,
  request_payload jsonb not null,
  response_payload jsonb not null,
  created_at timestamptz not null default now(),
  primary key (user_id, request_id)
);
alter table public.central_save_requests enable row level security;
revoke all on public.central_save_requests from public, anon, authenticated;
grant all on public.central_save_requests to service_role;

create or replace function public.save_central_generated_batch_v2(
  p_user_id uuid, p_request_id uuid, p_district text, p_method_key text, p_games jsonb
) returns jsonb
language plpgsql
security definer
set search_path = public, auth
as $$
declare
  v_existing public.central_generated_batches%rowtype;
  v_saved_request public.central_save_requests%rowtype;
  v_batch public.central_generated_batches%rowtype;
  v_total integer := 0;
  v_capacity integer := 0;
  v_game jsonb;
  v_games jsonb;
  v_filtered_games jsonb := '[]'::jsonb;
  v_saved_games jsonb := '[]'::jsonb;
  v_unsaved_games jsonb := '[]'::jsonb;
  v_count integer;
  v_distinct_count integer;
  v_method public.central_generation_methods%rowtype;
  v_key text;
  v_seen_keys text[] := array[]::text[];
  v_overwritten integer := 0;
  v_response jsonb;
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

  -- The request ledger is authoritative, including zero-save and overflow results.
  select * into v_saved_request from public.central_save_requests
   where user_id = p_user_id and request_id = p_request_id;
  if found then
    if v_saved_request.request_payload <> jsonb_build_object(
      'district',p_district,'method_key',p_method_key,'games',p_games
    ) then
      raise exception '같은 요청 식별자로 다른 내용이 전송되었습니다.' using errcode = '22023';
    end if;
    return v_saved_request.response_payload || jsonb_build_object('duplicate_retry',true);
  end if;

  -- Backward compatibility for batches created before the request ledger existed.
  select * into v_existing from public.central_generated_batches
   where user_id = p_user_id and request_id = p_request_id;
  if found then
    if v_existing.district <> p_district or v_existing.method_key <> p_method_key
       or coalesce(v_existing.request_payload, v_existing.games) <> p_games then
      raise exception '같은 요청 식별자로 다른 내용이 전송되었습니다.' using errcode = '22023';
    end if;
    if v_existing.response_payload is not null then
      v_response := v_existing.response_payload;
    else
      select coalesce(sum(game_count),0)::integer into v_total
        from public.central_generated_batches where user_id = p_user_id;
      v_response := jsonb_build_object('success',true,'duplicate_retry',true,
        'batch_id',v_existing.id,'saved_games',v_existing.game_count,
        'overwritten_games',0,'duplicate_games',0,'unsaved_games','[]'::jsonb,
        'member_total_games',v_total,'remaining_games',greatest(0,100-v_total),'limit',100);
    end if;
    insert into public.central_save_requests(user_id,request_id,request_payload,response_payload)
    values(p_user_id,p_request_id,
      jsonb_build_object('district',p_district,'method_key',p_method_key,'games',p_games),
      v_response);
    return v_response;
  end if;

  -- Validate current method access only for a genuinely new save. A retry of a
  -- completed request returns its stored response even if the method was later disabled.
  select * into v_method from public.central_generation_methods
   where method_key = p_method_key and active = true
     and array_position(array['east','west','south','north'], district)
         <= array_position(array['east','west','south','north'], p_district);
  if not found then
    raise exception '해당 구역에서 사용할 수 없는 생성 방법입니다.' using errcode = '42501';
  end if;

  -- A repeated combination is removed from its previous batch, regardless of district.
  -- The replacement is then written with the newest district and method metadata.
  for v_game in select value from jsonb_array_elements(p_games) loop
    v_key := public.gold_lotto_game_key(v_game);
    if v_key = any(v_seen_keys) then
      continue;
    end if;
    v_seen_keys := array_append(v_seen_keys, v_key);

    for v_batch in
      select * from public.central_generated_batches
       where user_id = p_user_id
       order by created_at, id
       for update
    loop
      select coalesce(jsonb_agg(item.value order by item.ord), '[]'::jsonb)
        into v_games
        from jsonb_array_elements(v_batch.games) with ordinality item(value, ord)
       where public.gold_lotto_game_key(item.value) <> v_key;
      if jsonb_array_length(v_games) < jsonb_array_length(v_batch.games) then
        v_overwritten := v_overwritten + 1;
        if jsonb_array_length(v_games) = 0 then
          delete from public.central_generated_batches where id = v_batch.id;
        else
          update public.central_generated_batches
             set games = v_games, game_count = jsonb_array_length(v_games)
           where id = v_batch.id;
        end if;
      end if;
    end loop;
    v_filtered_games := v_filtered_games || jsonb_build_array(v_game);
  end loop;

  select coalesce(sum(game_count),0)::integer into v_total
    from public.central_generated_batches where user_id = p_user_id;
  v_capacity := greatest(0, 100 - v_total);

  select coalesce(jsonb_agg(value order by ord) filter (where ord <= v_capacity), '[]'::jsonb),
         coalesce(jsonb_agg(value order by ord) filter (where ord > v_capacity), '[]'::jsonb)
    into v_saved_games, v_unsaved_games
    from jsonb_array_elements(v_filtered_games) with ordinality items(value, ord);

  if jsonb_array_length(v_saved_games) > 0 then
    insert into public.central_generated_batches
      (user_id,request_id,district,method_key,method_label,games,game_count,request_payload)
    values
      (p_user_id,p_request_id,p_district,p_method_key,v_method.method_label,
       v_saved_games,jsonb_array_length(v_saved_games),p_games)
    returning * into v_existing;
  end if;

  v_response := jsonb_build_object(
    'success',true,'duplicate_retry',false,
    'batch_id',v_existing.id,
    'saved_games',jsonb_array_length(v_saved_games),
    'overwritten_games',v_overwritten,
    'duplicate_games',v_overwritten,
    'unsaved_games',v_unsaved_games,
    'member_total_games',v_total + jsonb_array_length(v_saved_games),
    'remaining_games',greatest(0,100-v_total-jsonb_array_length(v_saved_games)),
    'limit',100
  );
  if jsonb_array_length(v_saved_games) > 0 then
    update public.central_generated_batches set response_payload = v_response
     where id = v_existing.id;
  end if;

  -- Always record the response, even when saved_games = 0 and every game
  -- remains in unsaved_games because the member quota is full.
  insert into public.central_save_requests(user_id,request_id,request_payload,response_payload)
  values(p_user_id,p_request_id,
    jsonb_build_object('district',p_district,'method_key',p_method_key,'games',p_games),
    v_response);
  return v_response;
end;
$$;

revoke all on function public.save_central_generated_batch_v2(uuid,uuid,text,text,jsonb) from public,anon,authenticated;
grant execute on function public.save_central_generated_batch_v2(uuid,uuid,text,text,jsonb) to service_role;
