-- Gold Lotto member profile table required by member-auth and member-admin.
-- Safe to run more than once.

create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  phone text unique,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.profiles
  add column if not exists phone text;

alter table public.profiles enable row level security;

drop policy if exists "Members can read own profile" on public.profiles;
create policy "Members can read own profile"
  on public.profiles for select
  to authenticated
  using (auth.uid() = id);

create or replace function public.sync_member_profile()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.profiles (id, phone, updated_at)
  values (new.id, new.phone, now())
  on conflict (id) do update
    set phone = excluded.phone,
        updated_at = now();
  return new;
end;
$$;

drop trigger if exists on_auth_user_profile_sync on auth.users;
create trigger on_auth_user_profile_sync
  after insert or update of phone on auth.users
  for each row execute procedure public.sync_member_profile();

insert into public.profiles (id, phone, updated_at)
select id, phone, now()
from auth.users
on conflict (id) do update
  set phone = excluded.phone,
      updated_at = now();
