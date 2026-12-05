------------------------------------------------------------------------------
-- HR, step 2: attendance
--
-- 2026-12-05. Yamen: "figure out what are the options that they submit that
-- they really attend to work in that time because a normal button will most
-- probably not be that authentic". And: optional for the owner, and optional
-- whether to use it at all.
--
-- So nothing here is on until an owner turns it on (clinics.attendance.on),
-- and no way of clocking in is chosen for them. Step 2 is the phone at the
-- clinic: where it was pressed, and from which network. Later steps add the
-- reception screen and the fingerprint device; they write the same punches.
--
--   attendance_punches  one press of "clock in" or "clock out". Append-only,
--                       like audit_log (0131) and the record history (0134):
--                       a punch is never edited or deleted, it is corrected.
--                       Each carries how much it can be believed — verified,
--                       likely, or check ("needs a look") — and why.
--   attendance_fixes    the corrections: a missing punch added, a wrong one
--                       set aside, a doubtful one accepted. Asked for by the
--                       person, or recorded by whoever runs the team with a
--                       reason. A day is always worked out from punches plus
--                       approved fixes, so the history of both stays whole.
--   attendance_months   a month locked for payroll. Nothing in it can be
--                       asked for or fixed until it is unlocked again.
--   clinic_networks     the clinic's own internet addresses. A clock-in from
--                       one of them is a second signal beside location: a web
--                       page cannot tell a faked GPS fix, so location alone
--                       is never "verified".
--
-- clinic_members gets:
--   clock_mode            auto (by pay deal: salaried and unpaid staff clock
--                         in, percentage and per-visit doctors are counted
--                         from their visits), always, or never.
--   attendance_notice_at  when they read what is recorded about them, before
--                         their first clock-in.
------------------------------------------------------------------------------

-- { on, ways: ["phone"], graceMin, radiusM, lat, lng, photo }
alter table clinics add column if not exists attendance jsonb not null default '{}'::jsonb
  check (jsonb_typeof(attendance) = 'object');

alter table clinic_members
  add column if not exists clock_mode text not null default 'auto'
    check (clock_mode in ('auto', 'always', 'never')),
  add column if not exists attendance_notice_at timestamptz;

------------------------------------------------------------------ networks
create table if not exists clinic_networks (
  id uuid primary key default gen_random_uuid(),
  clinic_id uuid not null references clinics(id) on delete cascade,
  ip text not null check (length(ip) between 2 and 64),
  label text not null default '' check (length(label) <= 60),
  added_by uuid references users(id) on delete set null,
  created_at timestamptz not null default now(),
  last_seen_at timestamptz
);
create unique index if not exists clinic_networks_ip_uniq on clinic_networks (clinic_id, ip);

------------------------------------------------------------------ punches
create table if not exists attendance_punches (
  id uuid primary key default gen_random_uuid(),
  clinic_id uuid not null references clinics(id) on delete cascade,
  member_id uuid not null references clinic_members(id) on delete cascade,
  kind text not null check (kind in ('in', 'out')),
  at timestamptz not null default now(),
  -- phone · desk · kiosk · passkey · device: a person proving it; auto: the
  -- worker closing a day nobody closed.
  way text not null check (way in ('phone', 'desk', 'kiosk', 'passkey', 'device', 'auto')),
  confidence text not null check (confidence in ('verified', 'likely', 'check')),
  -- Why it got that confidence, as codes the screen words: in_fence, network…
  reasons text[] not null default '{}',
  -- The raw signals: the fix (lat, lng, accuracy), distance, device.
  evidence jsonb not null default '{}'::jsonb check (jsonb_typeof(evidence) = 'object'),
  ip text,
  user_agent text,
  created_by uuid references users(id) on delete set null,
  created_at timestamptz not null default now()
);
create index if not exists attendance_punches_day_idx on attendance_punches (clinic_id, at);
create index if not exists attendance_punches_member_idx on attendance_punches (clinic_id, member_id, at);

create or replace function attendance_punches_append_only() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if tg_op = 'UPDATE' then
    -- Only forgetting a user who no longer exists.
    if (to_jsonb(new) - 'created_by') = (to_jsonb(old) - 'created_by')
       and (new.created_by is not distinct from old.created_by
            or (new.created_by is null and not exists (select 1 from users where id = old.created_by)))
    then
      return new;
    end if;
    raise exception 'attendance_punches is append-only: a punch is corrected by a fix'
      using errcode = 'restrict_violation';
  end if;
  -- DELETE: only with the membership or the clinic, gone by the time a cascade reaches here.
  if not exists (select 1 from clinic_members where id = old.member_id)
     or not exists (select 1 from clinics where id = old.clinic_id) then
    return old;
  end if;
  raise exception 'attendance_punches is append-only (a punch cannot be deleted)'
    using errcode = 'restrict_violation';
end $$;

drop trigger if exists attendance_punches_append_only on attendance_punches;
create trigger attendance_punches_append_only
  before update or delete on attendance_punches
  for each row execute function attendance_punches_append_only();

------------------------------------------------------------------ fixes
create table if not exists attendance_fixes (
  id uuid primary key default gen_random_uuid(),
  clinic_id uuid not null references clinics(id) on delete cascade,
  member_id uuid not null references clinic_members(id) on delete cascade,
  -- add: a punch that should have been made; void: a punch that should not
  -- count; accept: a doubtful punch looked at and believed.
  kind text not null check (kind in ('add', 'void', 'accept')),
  punch_kind text check (punch_kind in ('in', 'out')),
  at timestamptz,
  punch_id uuid references attendance_punches(id) on delete cascade,
  reason text not null default '' check (length(reason) <= 300),
  status text not null default 'pending' check (status in ('pending', 'approved', 'rejected')),
  asked_by uuid references users(id) on delete set null,
  asked_at timestamptz not null default now(),
  decided_by uuid references users(id) on delete set null,
  decided_at timestamptz,
  decision_note text not null default '' check (length(decision_note) <= 300),
  check (kind <> 'add' or (punch_kind is not null and at is not null and punch_id is null)),
  check (kind = 'add' or (punch_id is not null and punch_kind is null and at is null)),
  check ((status = 'pending') = (decided_at is null))
);
create index if not exists attendance_fixes_member_idx on attendance_fixes (clinic_id, member_id, asked_at);
create index if not exists attendance_fixes_pending_idx on attendance_fixes (clinic_id) where status = 'pending';

------------------------------------------------------------------ months
create table if not exists attendance_months (
  clinic_id uuid not null references clinics(id) on delete cascade,
  month date not null check (extract(day from month) = 1),
  locked_by uuid references users(id) on delete set null,
  locked_at timestamptz not null default now(),
  primary key (clinic_id, month)
);

------------------------------------------------------------------ access
do $$
declare t text;
begin
  foreach t in array array['clinic_networks', 'attendance_punches', 'attendance_fixes', 'attendance_months'] loop
    execute format('alter table %I enable row level security', t);
    execute format('drop policy if exists tenant_isolation on %I', t);
    execute format(
      'create policy tenant_isolation on %I for all to clinicos_app
         using (app_is_admin() or clinic_id = app_clinic_id())
         with check (app_is_admin() or clinic_id = app_clinic_id())', t);
    execute format('grant select, insert, update, delete on %I to clinicos_app', t);
  end loop;
end $$;
