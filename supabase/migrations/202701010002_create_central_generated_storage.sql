-- Gold Lotto: member-isolated central storage foundation
-- One member may store at most 100 games across east/west/south/north combined.
-- Existing member accounts and consent records are not modified by this migration.

create table if not exists public.central_generated_batches (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete restrict,
  request_id uuid not null,
  district text not null check (district in ('east', 'west', 'south', 'north')),
  games jsonb not null,
  game_count integer not null check (game_count between 1 and 100),
  created_at timestamptz not null default now(),
  constraint central_generated_batches_user_request_unique unique (user_id, request_id),
  constraint central_generated_batches_games_array check (
    jsonb_typeof(games) = 'array'
    and jsonb_array_length(games) between 1 and 100
    and jsonb_array_length(games) = game_count
  )
);

create index if not exists central_generated_batches_user_created_idx
  on public.central_generated_batches (user_id, created_at desc);

alter table public.central_generated_batches enable row level security;

drop policy if exists "Members read own central batches" on public.central_generated_batches;
create policy "Members read own central batches"
  on public.central_generated_batches
  for select
  to authenticated
  using (user_id = (select auth.uid()));

drop policy if exists "Members delete own central batches" on public.central_generated_batches;
create policy "Members delete own central batches"
  on public.central_generated_batches
  for delete
  to authenticated
  using (user_id = (select auth.uid()));

revoke all on public.central_generated_batches from anon, authenticated;
grant select, delete on public.central_generated_batches to authenticated;

create or replace function public.save_central_generated_batch(
  p_user_id uuid,
  p_request_id uuid,
  p_district text,
  p_games jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public, auth
as $$
declare
  v_user_id uuid := p_user_id;
  v_existing public.central_generated_batches%rowtype;
  v_total integer;
  v_game jsonb;
  v_number jsonb;
  v_count integer;
  v_distinct_count integer;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception '서버 저장 요청만 허용됩니다.' using errcode = '42501';
  end if;

  if v_user_id is null then
    raise exception '회원 식별자가 필요합니다.' using errcode = '28000';
  end if;

  if p_request_id is null then
    raise exception '요청 식별자가 필요합니다.' using errcode = '22023';
  end if;

  if p_district is null or p_district not in ('east', 'west', 'south', 'north') then
    raise exception '구역 값이 올바르지 않습니다.' using errcode = '22023';
  end if;

  if p_games is null or jsonb_typeof(p_games) <> 'array'
     or jsonb_array_length(p_games) < 1 or jsonb_array_length(p_games) > 100 then
    raise exception '게임은 1개 이상 100개 이하로 전송해야 합니다.' using errcode = '22023';
  end if;

  -- Validate every game as six distinct integer values from 1 through 45.
  for v_game in select value from jsonb_array_elements(p_games)
  loop
    if jsonb_typeof(v_game) <> 'array' or jsonb_array_length(v_game) <> 6 then
      raise exception '각 게임은 번호 6개여야 합니다.' using errcode = '22023';
    end if;

    for v_number in select value from jsonb_array_elements(v_game)
    loop
      if jsonb_typeof(v_number) <> 'number'
         or (v_number #>> '{}')::numeric <> trunc((v_number #>> '{}')::numeric)
         or (v_number #>> '{}')::integer < 1
         or (v_number #>> '{}')::integer > 45 then
        raise exception '번호는 1부터 45까지의 정수여야 합니다.' using errcode = '22023';
      end if;
    end loop;

    select count(*), count(distinct (value #>> '{}')::integer)
      into v_count, v_distinct_count
      from jsonb_array_elements(v_game);
    if v_count <> 6 or v_distinct_count <> 6 then
      raise exception '한 게임 안에 중복 번호가 있습니다.' using errcode = '22023';
    end if;
  end loop;

  -- Serialize simultaneous saves for the same member to prevent exceeding 100.
  perform pg_advisory_xact_lock(hashtextextended(v_user_id::text, 0));

  -- A retry with the same request ID is idempotent; altered payloads are rejected.
  select * into v_existing
    from public.central_generated_batches
   where user_id = v_user_id and request_id = p_request_id;

  if found then
    if v_existing.district <> p_district or v_existing.games <> p_games then
      raise exception '같은 요청 식별자로 다른 내용이 전송되었습니다.' using errcode = '22023';
    end if;
    select coalesce(sum(game_count), 0)::integer into v_total
      from public.central_generated_batches where user_id = v_user_id;
    return jsonb_build_object(
      'success', true,
      'duplicate_retry', true,
      'batch_id', v_existing.id,
      'saved_games', v_existing.game_count,
      'member_total_games', v_total,
      'limit', 100
    );
  end if;

  select coalesce(sum(game_count), 0)::integer into v_total
    from public.central_generated_batches where user_id = v_user_id;

  if v_total + jsonb_array_length(p_games) > 100 then
    raise exception '중앙 저장 한도는 회원별 네 구역 합산 100게임입니다.' using errcode = '54000';
  end if;

  insert into public.central_generated_batches (user_id, request_id, district, games, game_count)
  values (v_user_id, p_request_id, p_district, p_games, jsonb_array_length(p_games))
  returning * into v_existing;

  return jsonb_build_object(
    'success', true,
    'duplicate_retry', false,
    'batch_id', v_existing.id,
    'saved_games', v_existing.game_count,
    'member_total_games', v_total + v_existing.game_count,
    'limit', 100
  );
end;
$$;

revoke all on function public.save_central_generated_batch(uuid, uuid, text, jsonb) from public, anon, authenticated;
grant execute on function public.save_central_generated_batch(uuid, uuid, text, jsonb) to service_role;
