------------------------------------------------------------------------------
-- When a service can be booked online
--
-- 2026-12-03. Yamen: "I want a certain service to only appear in a certain
-- time." A clinic that does laser on Tuesday evenings, or runs a December
-- offer, had no way to say so: the booking page offered every service at every
-- hour the clinic and the doctor were open.
--
-- Three columns on the service, all empty by default, so every service books
-- exactly as before until a clinic sets them:
--
--   online_hours   the weekly times a patient may book it online, as
--                  {"sun": [["16:00","20:00"]], ...}. A day missing or empty is
--                  closed for it. Null: whenever the clinic and doctor are open.
--   online_from    the first day it can be booked for. Null: from today.
--   online_until   the last day. Null: no end. Past it, the booking page no
--                  longer lists the service.
--
-- Online only: the booking page, a patient moving their own visit, and the
-- automations told to keep to the booking link's rules. The desk books any
-- service whenever the clinic is open (lib/slots `online`).
------------------------------------------------------------------------------

alter table services add column if not exists online_hours jsonb
  check (online_hours is null or jsonb_typeof(online_hours) = 'object');
alter table services add column if not exists online_from date;
alter table services add column if not exists online_until date;

alter table services drop constraint if exists services_online_dates_ordered;
alter table services add constraint services_online_dates_ordered
  check (online_from is null or online_until is null or online_from <= online_until);
