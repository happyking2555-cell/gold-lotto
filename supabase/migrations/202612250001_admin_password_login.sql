-- Gold Lotto: allow password-only administrator actions without a member auth account.
-- Existing subscription records and member data are preserved.
alter table public.member_subscriptions
  alter column updated_by drop not null;
