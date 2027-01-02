-- Gold Lotto: server-side signup consent evidence.
-- Consent rows are deleted together with the account; no separate archive is retained.

create table if not exists public.member_consent_records (
  user_id uuid primary key references auth.users(id) on delete cascade,
  terms_agreed boolean not null check (terms_agreed = true),
  privacy_agreed boolean not null check (privacy_agreed = true),
  membership_notice_confirmed boolean not null check (membership_notice_confirmed = true),
  document_version text not null check (length(trim(document_version)) between 1 and 40),
  consented_at timestamptz not null
);

alter table public.member_consent_records enable row level security;
revoke all on public.member_consent_records from public, anon, authenticated;
grant all on public.member_consent_records to service_role;
