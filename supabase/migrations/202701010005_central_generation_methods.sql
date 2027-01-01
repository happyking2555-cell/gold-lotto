-- Gold Lotto: configurable, district-scoped generation methods for Central.
-- Existing batches are retained and marked as legacy until their method is identified.

create table if not exists public.central_generation_methods (
  method_key text primary key,
  district text not null check (district in ('east','west','south','north')),
  method_label text not null,
  active boolean not null default true,
  sort_order integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint central_generation_methods_key_format check (method_key ~ '^[a-z][a-z0-9_]{2,63}$')
);

alter table public.central_generated_batches
  add column if not exists method_key text,
  add column if not exists method_label text;

update public.central_generated_batches
set method_key = coalesce(method_key, 'legacy_unclassified'),
    method_label = coalesce(method_label, '기존 저장 결과')
where method_key is null or method_label is null;

alter table public.central_generated_batches
  alter column method_key set not null,
  alter column method_label set not null;

create index if not exists central_generated_batches_user_district_method_idx
  on public.central_generated_batches (user_id, district, method_key, created_at desc);

-- Initial active methods are only those already connected to existing generators.
insert into public.central_generation_methods(method_key,district,method_label,active,sort_order)
values
 ('east_frequency_recommendation','east','빈도 추천 조합',true,10),
 ('west_standard_combination','west','조건 조합 생성',true,10),
 ('south_filter_combination','south','필터 조합',true,10),
 ('south_band_code','south','번호대 코드조합',true,20),
 ('north_manual_numbers','north','수동 번호 조합',true,10),
 -- Reserved slots make the intended 1 / 2 / 3 / 4 method structure expandable.
 ('west_method_2','west','서구 추가 생성 방법 2',false,20),
 ('south_method_3','south','남구 추가 생성 방법 3',false,30),
 ('north_method_2','north','북구 추가 생성 방법 2',false,20),
 ('north_method_3','north','북구 추가 생성 방법 3',false,30),
 ('north_method_4','north','북구 추가 생성 방법 4',false,40)
on conflict (method_key) do nothing;

alter table public.central_generation_methods enable row level security;
revoke all on public.central_generation_methods from anon, authenticated;
grant all on public.central_generation_methods to service_role;

create or replace function public.save_central_generated_batch_v2(
  p_user_id uuid, p_request_id uuid, p_district text, p_method_key text, p_games jsonb
) returns jsonb language plpgsql security definer set search_path = public, auth as $$
declare
  v_existing public.central_generated_batches%rowtype;
  v_total integer;
  v_game jsonb;
  v_count integer;
  v_distinct_count integer;
  v_method public.central_generation_methods%rowtype;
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
  select * into v_method from public.central_generation_methods
   where method_key = p_method_key and district = p_district and active = true;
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
  select * into v_existing from public.central_generated_batches
   where user_id = p_user_id and request_id = p_request_id;
  if found then
    if v_existing.district <> p_district or v_existing.method_key <> p_method_key or v_existing.games <> p_games then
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
  insert into public.central_generated_batches(user_id,request_id,district,method_key,method_label,games,game_count)
  values(p_user_id,p_request_id,p_district,p_method_key,v_method.method_label,p_games,jsonb_array_length(p_games))
  returning * into v_existing;
  return jsonb_build_object('success',true,'duplicate_retry',false,'batch_id',v_existing.id,
    'saved_games',v_existing.game_count,'member_total_games',v_total+v_existing.game_count,'limit',100);
end;
$$;
revoke all on function public.save_central_generated_batch_v2(uuid,uuid,text,text,jsonb) from public,anon,authenticated;
grant execute on function public.save_central_generated_batch_v2(uuid,uuid,text,text,jsonb) to service_role;
