------------------------------------------------------------------------------
-- Reports
--
-- 2026-12-03. Yamen: "a new section, reporting and analytics, in detail for
-- everything in the system … limited in what is seen by permissions." It is
-- one sidebar section, /reports, with a tick per area under it (lib/permissions
-- `reports.*`). The money figures are the old Finance → Analytics, kept under
-- its key `invoices.analytics` because the dashboard, the payments download
-- and the worker's day-end alert all read it.
--
-- 1. Money for a doctor becomes the owner's choice.
--
-- Until today a doctor who was not on full access never saw the clinic's
-- money, whatever was ticked: `ownInvoicesOnly` refused the page. And the tick
-- was often there without anybody choosing it — switching Invoices on in the
-- access editor ticked every action under it, Analytics included. Yamen now
-- wants an owner to be able to show a partner doctor the clinic's figures, so
-- from this release the tick means what it says. Starting every such doctor at
-- "no" keeps what they see exactly as it was; an owner who wants a partner to
-- see the money ticks it, knowingly, on the new Reports switch.
--
-- Custom maps only. A row with no level resolves to the job's defaults, which
-- never held it; a doctor on full access already saw it and keeps it.
--
-- The same stale tick was not quite inert: the branches table and the money
-- line on the day-end alert read it without asking `ownInvoicesOnly`. This
-- closes both.
--
-- 2. Two indexes the reports lean on: messages by clinic and time (every
-- other messages index is per conversation or per outbox), and the reminder
-- runs of one appointment (did this visit get a reminder?).
------------------------------------------------------------------------------

update clinic_members
   set permissions = jsonb_set(permissions, '{caps,invoices.analytics}', 'false'::jsonb)
 where role = 'doctor'
   and not is_owner
   and permissions->>'level' = 'custom'
   and permissions->'caps'->>'invoices.analytics' = 'true';

create index if not exists messages_clinic_created_idx on messages (clinic_id, created_at);

create index if not exists automation_runs_appointment_idx on automation_runs (appointment_id)
  where appointment_id is not null;
