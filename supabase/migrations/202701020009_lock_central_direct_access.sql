-- Gold Lotto security hardening: central data is accessible only through authenticated Edge Functions.
-- The Edge Functions validate current server-side session, approval, expiry and district.
-- Direct authenticated table access would bypass those checks, so remove it entirely.

drop policy if exists "Members read own central batches" on public.central_generated_batches;
drop policy if exists "Members delete own central batches" on public.central_generated_batches;
drop policy if exists "Admins read all central batches" on public.central_generated_batches;

revoke all on public.central_generated_batches from anon, authenticated;
grant all on public.central_generated_batches to service_role;

revoke all on public.central_generation_methods from anon, authenticated;
grant all on public.central_generation_methods to service_role;
