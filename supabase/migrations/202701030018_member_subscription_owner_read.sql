-- Gold Lotto: member subscription data is readable only by its owner.
-- All writes and administrative reads are performed by service-role Edge Functions.
alter table public.member_subscriptions enable row level security;

-- Replace any legacy policies so permissive policies cannot widen member access.
do $$
declare
  policy_row record;
begin
  for policy_row in
    select policyname
      from pg_policies
     where schemaname = 'public'
       and tablename = 'member_subscriptions'
  loop
    execute format('drop policy if exists %I on public.member_subscriptions', policy_row.policyname);
  end loop;
end;
$$;

revoke all on table public.member_subscriptions from public, anon, authenticated;
grant select on table public.member_subscriptions to authenticated;

create policy "Members read own subscription"
  on public.member_subscriptions
  for select
  to authenticated
  using (user_id = (select auth.uid()));
