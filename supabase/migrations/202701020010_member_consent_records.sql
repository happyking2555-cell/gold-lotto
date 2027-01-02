-- Gold Lotto: server-side signup consent evidence.
-- Consent rows are deleted together with the account; no separate archive is retained.
-- The surrogate key allows future re-consent events to be appended by document version.

create table if not exists public.member_consent_records (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  terms_agreed boolean not null check (terms_agreed = true),
  privacy_agreed boolean not null check (privacy_agreed = true),
  membership_notice_confirmed boolean not null check (membership_notice_confirmed = true),
  document_version text not null check (length(trim(document_version)) between 1 and 40),
  consented_at timestamptz not null
);

create index if not exists member_consent_records_user_time_idx
  on public.member_consent_records(user_id, consented_at desc);

alter table public.member_consent_records enable row level security;
revoke all on public.member_consent_records from public, anon, authenticated;
grant all on public.member_consent_records to service_role;
