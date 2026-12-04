-- HIPAA mode, and the emailed second step it requires (2026-12-04).
--
-- HIPAA mode is an opt-in switch per clinic: anything a person would notice
-- stays behind it (docs/security/hipaa-mode.md). This migration carries the
-- first of those things, a code emailed at sign-in.
--
-- The second step belongs to the session, not to the user:
-- - Each sign-in on each device proves the mailbox again.
-- - `mfa_at` stays null until it has, and requireClinic refuses a HIPAA clinic
--   to a session without it (lib/auth.ts).
-- - The pending code lives on the same row, as an HMAC (lib/otp-code.ts). A
--   code is spent on that session or nowhere, and signing out takes it along.

alter table clinics add column if not exists hipaa_mode boolean not null default false;
alter table clinics add column if not exists hipaa_mode_at timestamptz;
alter table clinics add column if not exists hipaa_mode_by uuid references users(id) on delete set null;

alter table sessions add column if not exists mfa_at timestamptz;
alter table sessions add column if not exists mfa_code_hash text;
alter table sessions add column if not exists mfa_code_sent_at timestamptz;
alter table sessions add column if not exists mfa_code_attempts int not null default 0;

-- "Trust this device for 30 days".
--
-- The browser holds a random token in the `cos_device` cookie; only its hash
-- is stored here. A row is one person trusting that browser, so two people
-- sharing a desk computer each make their own choice, and resetting a
-- password ends every trust that person gave (reset/[token]/actions.ts).
create table if not exists trusted_devices (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references users(id) on delete cascade,
  token_hash text not null,
  user_agent text,
  ip text,
  created_at timestamptz not null default now(),
  last_used_at timestamptz not null default now(),
  expires_at timestamptz not null,
  unique (user_id, token_hash)
);
create index if not exists trusted_devices_user_idx on trusted_devices (user_id, expires_at);

-- Own rows only, like sessions. The sign-in path reaches it through withSystem.
alter table trusted_devices enable row level security;
drop policy if exists trusted_devices_access on trusted_devices;
create policy trusted_devices_access on trusted_devices for all to clinicos_app
  using (app_is_admin() or user_id = app_user_id())
  with check (app_is_admin() or user_id = app_user_id());
