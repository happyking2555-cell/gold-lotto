-- Gold Lotto: member-isolated Central storage
-- Each member has a separate 100-game limit within their own district.

create table if not exists public.central_generated_batches (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete restrict,
  request_id uuid not null,
  district text not null check (district in ('east','west','south','north')),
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
create policy "Members read own central batches" on public.central_generated_batches
  for select to authenticated using (user_id = (select auth.uid()));
drop policy if exists "Members delete own central batches" on public.central_generated_batches;
create policy "Members delete own central batches" on public.central_generated_batches
  for delete to authenticated using (user_id = (select auth.uid()));
drop policy if exists "Admins read all central batches" on public.central_generated_batches;
create policy "Admins read all central batches" on public.central_generated_batches
  for select to authenticated using ((auth.jwt() -> 'app_metadata' ->> 'role') = 'admin');
revoke all on public.central_generated_batches from anon, authenticated;
grant select, delete on public.central_generated_batches to authenticated;

create or replace function public.save_central_generated_batch(
  p_user_id uuid, p_request_id uuid, p_district text, p_games jsonb
) returns jsonb language plpgsql security definer set search_path = public, auth as $$
declare
  v_existing public.central_generated_batches%rowtype;
  v_total integer;
  v_game jsonb;
  v_count integer;
  v_distinct_count integer;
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
  select * into v_existing from public.central_generated_batches
   where user_id = p_user_id and request_id = p_request_id;
  if found then
    if v_existing.district <> p_district or v_existing.games <> p_games then
      raise exception '같은 요청 식별자로 다른 내용이 전송되었습니다.' using errcode = '22023';
    end if;
    select coalesce(sum(game_count),0)::integer into v_total
      from public.central_generated_batches where user_id = p_user_id and district = p_district;
    return jsonb_build_object('success',true,'duplicate_retry',true,'batch_id',v_existing.id,
      'saved_games',v_existing.game_count,'member_total_games',v_total,'limit',100);
  end if;
  select coalesce(sum(game_count),0)::integer into v_total
    from public.central_generated_batches where user_id = p_user_id and district = p_district;
  if v_total + jsonb_array_length(p_games) > 100 then
    raise exception '본인 회원 구역의 중앙 저장 한도는 100게임입니다.' using errcode = '54000';
  end if;
  insert into public.central_generated_batches(user_id,request_id,district,games,game_count)
  values(p_user_id,p_request_id,p_district,p_games,jsonb_array_length(p_games))
  returning * into v_existing;
  return jsonb_build_object('success',true,'duplicate_retry',false,'batch_id',v_existing.id,
    'saved_games',v_existing.game_count,'member_total_games',v_total+v_existing.game_count,'limit',100);
end;
$$;
revoke all on function public.save_central_generated_batch(uuid,uuid,text,jsonb) from public,anon,authenticated;
grant execute on function public.save_central_generated_batch(uuid,uuid,text,jsonb) to service_role;
