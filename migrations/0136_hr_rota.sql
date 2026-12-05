------------------------------------------------------------------------------
-- HR, step 1: the rota
--
-- 2026-12-05. Yamen wants an HR module shaped for clinics: split shifts,
-- on-call doctors, staff who are off one Thursday and on another. The week a
-- person usually works is already stored (clinic_members.working_hours, until
-- now only for doctors, whose hours are what the booking link offers). What
-- was missing is the date: "Rana works 4–9 this Thursday instead", "Dr Sami is
-- on call on the 12th", "Omar is off on Sunday".
--
-- One row is one person's decision about one date:
--
--   work     these hours instead of the usual ones (an extra day is the same:
--            a day with no usual hours that now has some);
--   off      not working that day, whatever the usual week says (a rota day
--            off — leave, with its balance and approval, is a later step);
--   on_call  reachable during these hours, on top of whatever else that day is.
--
-- `work` and `off` exclude each other — a day has one answer to "when is this
-- person here" — so they share one unique index; `on_call` has its own.
--
-- For a doctor the rota is the bookable hours: the slot engine reads `work` and
-- `off` rows (lib/slots) while the clinic has the HR module. A module switched
-- off leaves its rows where they are and the booking link goes back to the
-- usual week.
--
-- Deleted with the membership, like doctor_time_off: it describes a schedule,
-- not a record anybody needs once the person has gone.
------------------------------------------------------------------------------

create table if not exists rota_days (
  id uuid primary key default gen_random_uuid(),
  clinic_id uuid not null references clinics(id) on delete cascade,
  member_id uuid not null references clinic_members(id) on delete cascade,
  on_date date not null,
  kind text not null check (kind in ('work', 'off', 'on_call')),
  -- [["09:00","14:00"],["17:00","21:00"]] for work and on_call; [] for off.
  ranges jsonb not null default '[]'::jsonb check (jsonb_typeof(ranges) = 'array'),
  note text not null default '' check (length(note) <= 120),
  created_by uuid references users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (kind = 'off' or jsonb_array_length(ranges) between 1 and 6),
  check (kind <> 'off' or jsonb_array_length(ranges) = 0)
);

create unique index if not exists rota_days_hours_uniq
  on rota_days (clinic_id, member_id, on_date) where kind in ('work', 'off');
create unique index if not exists rota_days_on_call_uniq
  on rota_days (clinic_id, member_id, on_date) where kind = 'on_call';
create index if not exists rota_days_date_idx on rota_days (clinic_id, on_date);

alter table rota_days enable row level security;
drop policy if exists tenant_isolation on rota_days;
create policy tenant_isolation on rota_days for all to clinicos_app
  using (app_is_admin() or clinic_id = app_clinic_id())
  with check (app_is_admin() or clinic_id = app_clinic_id());

grant select, insert, update, delete on rota_days to clinicos_app;
