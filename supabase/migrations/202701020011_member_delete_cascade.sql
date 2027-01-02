-- Gold Lotto: make member-account deletion atomic for dependent member data.
-- Auth user deletion now cascades to Central batches, subscriptions, profiles,
-- and consent records. Payment ledger rows retain transaction evidence with a
-- nullable user_id, according to the existing payment-ledger policy.

alter table public.central_generated_batches
  drop constraint if exists central_generated_batches_user_id_fkey;

alter table public.central_generated_batches
  add constraint central_generated_batches_user_id_fkey
  foreign key (user_id) references auth.users(id) on delete cascade;
