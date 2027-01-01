-- Allow administrators to inspect central batches across all districts.
-- Member isolation remains unchanged for non-admin users.
drop policy if exists "Admins read all central batches" on public.central_generated_batches;
create policy "Admins read all central batches"
  on public.central_generated_batches
  for select
  to authenticated
  using ((auth.jwt() -> 'app_metadata' ->> 'role') = 'admin');
