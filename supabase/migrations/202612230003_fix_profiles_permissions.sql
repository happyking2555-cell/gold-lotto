-- Gold Lotto: repair profiles privileges without changing or deleting member data.
-- Safe to run repeatedly.

grant usage on schema public to service_role, authenticated;
grant all privileges on table public.profiles to service_role;
grant select on table public.profiles to authenticated;

-- Keep the auth.users trigger able to maintain profiles.
alter function public.sync_member_profile() owner to postgres;
grant execute on function public.sync_member_profile() to postgres, service_role;

-- Ensure the profile table remains protected by row-level security for normal users.
alter table public.profiles enable row level security;

drop policy if exists "Members can read own profile" on public.profiles;
create policy "Members can read own profile"
  on public.profiles
  for select
  to authenticated
  using (auth.uid() = id);
