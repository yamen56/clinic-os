------------------------------------------------------------------------------
-- The audit log becomes evidence: where it came from, which patient, and
-- nobody can rewrite it.
--
-- 2026-12-04. Part of the HIPAA-grade work (docs/security/). Three gaps:
--
--   1. A row said who and what, never from where. `ip` and `user_agent` are
--      the first two questions after a leak ("was that really her, at the
--      desk?") and the log could not answer either.
--   2. "Who opened this patient's record" meant matching entity_id for some
--      actions and digging detail->>'patientId' out for others. `patient_id`
--      is one indexed column for both. No foreign key, on purpose: the trail
--      must outlive the patient it describes.
--   3. The app role could UPDATE and DELETE its own clinic's rows. A log the
--      writer can edit proves nothing. The trigger below refuses both, with
--      the same two exceptions 0013 found were needed for document_events:
--        - DELETE while the clinic itself is being removed (the cascade);
--        - UPDATE that only nulls user_id / impersonated_by because that
--          user was deleted (the `on delete set null` foreign keys).
--      Everything else fails, from any role, superuser included.
------------------------------------------------------------------------------

alter table audit_log add column if not exists ip text;
alter table audit_log add column if not exists user_agent text;
alter table audit_log add column if not exists patient_id uuid;

-- Fill patient_id for the rows already written, before the trigger exists.
update audit_log
   set patient_id = case
         when entity = 'patient' then entity_id
         else coalesce(detail->>'patientId', detail->>'patient_id')
       end::uuid
 where patient_id is null
   and case
         when entity = 'patient' then entity_id
         else coalesce(detail->>'patientId', detail->>'patient_id')
       end ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';

create index if not exists audit_log_patient_idx
  on audit_log (clinic_id, patient_id, created_at desc) where patient_id is not null;
create index if not exists audit_log_user_idx
  on audit_log (clinic_id, user_id, created_at desc);

create or replace function audit_log_append_only() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if tg_op = 'UPDATE' then
    -- Only the users foreign keys may touch a row, and only to forget a user
    -- who no longer exists. Every other column must be exactly as it was.
    if (to_jsonb(new) - 'user_id' - 'impersonated_by') = (to_jsonb(old) - 'user_id' - 'impersonated_by')
       and (new.user_id is not distinct from old.user_id
            or (new.user_id is null and not exists (select 1 from users where id = old.user_id)))
       and (new.impersonated_by is not distinct from old.impersonated_by
            or (new.impersonated_by is null and not exists (select 1 from users where id = old.impersonated_by)))
    then
      return new;
    end if;
    raise exception 'audit_log is append-only (UPDATE is never permitted)'
      using errcode = 'restrict_violation';
  end if;

  -- DELETE: only inside the cascade from removing the clinic, which is gone
  -- by the time this fires. Rows with no clinic (sign-ins, agency actions)
  -- are never deleted.
  if old.clinic_id is not null and not exists (select 1 from clinics where id = old.clinic_id) then
    return old;
  end if;
  raise exception 'audit_log is append-only (a row cannot be deleted while its clinic exists)'
    using errcode = 'restrict_violation';
end $$;

drop trigger if exists audit_log_append_only on audit_log;
create trigger audit_log_append_only
  before update or delete on audit_log
  for each row execute function audit_log_append_only();
