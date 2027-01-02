-- Gold Lotto: protect administrator identities at the Auth database boundary.
-- The admin role is stored in Supabase Auth raw_app_meta_data (app_metadata).
-- Prevent deleting an administrator or removing the role through Auth APIs.
create or replace function public.guard_gold_lotto_admin_identity()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if coalesce(old.raw_app_meta_data ->> 'role', '') = 'admin' then
    if tg_op = 'DELETE' then
      raise exception '관리자 계정은 삭제할 수 없습니다.' using errcode = '42501';
    end if;
    if tg_op = 'UPDATE'
       and coalesce(new.raw_app_meta_data ->> 'role', '') <> 'admin' then
      raise exception '관리자 권한은 해제할 수 없습니다.' using errcode = '42501';
    end if;
  end if;
  if tg_op = 'DELETE' then
    return old;
  end if;
  return new;
end;
$$;

alter function public.guard_gold_lotto_admin_identity() owner to postgres;
revoke all on function public.guard_gold_lotto_admin_identity() from public, anon, authenticated, service_role;

drop trigger if exists protect_gold_lotto_admin_delete on auth.users;
create trigger protect_gold_lotto_admin_delete
  before delete on auth.users
  for each row execute function public.guard_gold_lotto_admin_identity();

drop trigger if exists protect_gold_lotto_admin_role on auth.users;
create trigger protect_gold_lotto_admin_role
  before update of raw_app_meta_data on auth.users
  for each row execute function public.guard_gold_lotto_admin_identity();
