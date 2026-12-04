-- The lock screen for HIPAA-mode clinics (2026-12-04).
--
-- A screen nobody has touched for the clinic's minutes locks, and opens again
-- with the person's PIN, their password or an emailed code. After 12 hours
-- without use the session ends. This applies only in HIPAA mode
-- (docs/security/hipaa-mode.md).
--
-- One column decides it: `sessions.active_at`.
-- - Only an explicit heartbeat from a screen someone is using moves it
--   (/api/c/[slug]/activity). Event streams, polling and page loads never do,
--   so a dashboard left open on a wall still locks.
-- - Locking by hand moves it 65 minutes back: older than any clinic's lock
--   (60 minutes plus grace), far short of the 12-hour sign-out. Unlocking
--   sets it to now().
-- - requireClinic compares it with the database clock, plus two minutes of
--   grace, so the browser always locks first and the server is the backstop.
--
-- `unlock_failures` counts wrong answers at the lock screen. The fifth ends
-- the session.

alter table clinics add column if not exists idle_lock_minutes smallint not null default 15;
alter table clinics drop constraint if exists clinics_idle_lock_minutes_check;
alter table clinics add constraint clinics_idle_lock_minutes_check
  check (idle_lock_minutes in (5, 10, 15, 30, 60));

alter table sessions add column if not exists active_at timestamptz not null default now();
alter table sessions add column if not exists unlock_failures smallint not null default 0;
