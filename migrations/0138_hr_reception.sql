------------------------------------------------------------------------------
-- HR, step 3a: clocking in at the reception
--
-- 2026-12-05. The strongest proof without hardware is the clinic's own screen:
-- a computer or a cheap tablet at the reception, paired once by the owner,
-- showing a code that changes every 30 seconds. A phone that scans it, or a
-- person who types its four digits, was standing in front of it a moment ago.
-- The same screen can be a kiosk: tap your name, type your PIN (the one staff
-- already set for in-person signing, users.kiosk_pin_hash).
--
--   attendance_screens  one paired screen. `secret` makes its codes (HMAC of
--                       the 30-second window); `token_hash` is the hash of the
--                       cookie the screen was given at pairing, which is all
--                       it carries — the screen needs nobody signed in.
--                       `last_ip` is where it last asked for a code from:
--                       a phone clocking in on the same address was on the
--                       clinic's own internet.
--   attendance_photos   the photo safeguard, when the owner turns it on: a
--                       picture taken with a clock-in, kept 60 days and then
--                       deleted by the worker (purged_at). Its own table
--                       because punches never change.
------------------------------------------------------------------------------

create table if not exists attendance_screens (
  id uuid primary key default gen_random_uuid(),
  clinic_id uuid not null references clinics(id) on delete cascade,
  name text not null default '' check (length(name) <= 60),
  secret text not null,
  token_hash text not null unique,
  paired_by uuid references users(id) on delete set null,
  created_at timestamptz not null default now(),
  last_seen_at timestamptz,
  last_ip text,
  revoked_at timestamptz
);
create index if not exists attendance_screens_clinic_idx on attendance_screens (clinic_id) where revoked_at is null;

create table if not exists attendance_photos (
  punch_id uuid primary key references attendance_punches(id) on delete cascade,
  clinic_id uuid not null references clinics(id) on delete cascade,
  storage_path text not null,
  created_at timestamptz not null default now(),
  purged_at timestamptz
);
create index if not exists attendance_photos_due_idx on attendance_photos (created_at) where purged_at is null;

-- The screen a desk or kiosk punch was made at is in the punch's evidence
-- (evidence.screen), not a column: a foreign key that nulls itself would be an
-- update to a row that never changes (0137's trigger).

do $$
declare t text;
begin
  foreach t in array array['attendance_screens', 'attendance_photos'] loop
    execute format('alter table %I enable row level security', t);
    execute format('drop policy if exists tenant_isolation on %I', t);
    execute format(
      'create policy tenant_isolation on %I for all to clinicos_app
         using (app_is_admin() or clinic_id = app_clinic_id())
         with check (app_is_admin() or clinic_id = app_clinic_id())', t);
    execute format('grant select, insert, update, delete on %I to clinicos_app', t);
  end loop;
end $$;
