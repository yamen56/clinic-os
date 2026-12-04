-- 0134: what a record said stays said, and a deleted file can come back (HIPAA work, Phase 7).
--
-- 1. The version history of patient notes (0037) and visit records (0108) is
--    the answer to "what did this note say last Tuesday". Until now the app
--    could rewrite it like any other row. These triggers make it append-only,
--    the way 0131 did for audit_log, with the exceptions the app relies on:
--
--      * a foreign key forgetting a user or a category that no longer exists;
--      * a visit record's own author, still typing in the same sitting, folding
--        their edits into the version they opened (the 10-minute coalescing in
--        the treatment records route; 11 here, so a save on the edge passes);
--      * removing the note, the record or the clinic, which takes the history
--        with it, as before.
--
--    The visit-record trigger is named to sort before `_touch`: Postgres fires
--    same-event triggers in name order, and it must see `updated_at` as the
--    row had it, before the touch moves it.
--
-- 2. patient_files_bin: deleting a patient's file moves it here for 30 days,
--    and keeps its bytes in storage. An owner can put it back from the
--    Activity log; after 30 days the worker deletes the bytes and the row.
--    The row is kept whole as jsonb, so a column added to patient_files later
--    is carried without changing this table.

------------------------------------------------------------------ notes
create or replace function patient_note_versions_append_only() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if tg_op = 'UPDATE' then
    if (to_jsonb(new) - 'author_id' - 'category_id') = (to_jsonb(old) - 'author_id' - 'category_id')
       and (new.author_id is not distinct from old.author_id
            or (new.author_id is null and not exists (select 1 from users where id = old.author_id)))
       and (new.category_id is not distinct from old.category_id
            or (new.category_id is null and not exists (select 1 from note_categories where id = old.category_id)))
    then
      return new;
    end if;
    raise exception 'patient_note_versions is append-only: a note is corrected by a new version'
      using errcode = 'restrict_violation';
  end if;

  -- DELETE: only with the note or the clinic, which are gone by the time a cascade reaches here.
  if not exists (select 1 from patient_notes where id = old.note_id)
     or not exists (select 1 from clinics where id = old.clinic_id) then
    return old;
  end if;
  raise exception 'patient_note_versions is append-only (a version cannot be deleted while its note exists)'
    using errcode = 'restrict_violation';
end $$;

drop trigger if exists patient_note_versions_append_only on patient_note_versions;
create trigger patient_note_versions_append_only
  before update or delete on patient_note_versions
  for each row execute function patient_note_versions_append_only();

------------------------------------------------------------ visit records
create or replace function visit_record_versions_append_only() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  me text := nullif(current_setting('app.user_id', true), '');
begin
  if tg_op = 'UPDATE' then
    -- A user who no longer exists, forgotten.
    if (to_jsonb(new) - 'author_id') = (to_jsonb(old) - 'author_id')
       and new.author_id is null
       and not exists (select 1 from users where id = old.author_id) then
      return new;
    end if;
    -- The same sitting: the version's own author, within 11 minutes of its last
    -- save, changing only what the record says.
    if old.author_id is not null
       and me = old.author_id::text
       and old.updated_at > now() - interval '11 minutes'
       and (to_jsonb(new) - array['complaint', 'exam', 'diagnosis', 'plan', 'vitals', 'updated_at'])
         = (to_jsonb(old) - array['complaint', 'exam', 'diagnosis', 'plan', 'vitals', 'updated_at']) then
      return new;
    end if;
    raise exception 'visit_record_versions is append-only: a record is corrected by a new version'
      using errcode = 'restrict_violation';
  end if;

  if not exists (select 1 from visit_records where id = old.record_id)
     or not exists (select 1 from clinics where id = old.clinic_id) then
    return old;
  end if;
  raise exception 'visit_record_versions is append-only (a version cannot be deleted while its record exists)'
    using errcode = 'restrict_violation';
end $$;

-- "append_only" sorts before "touch": this sees updated_at before the touch moves it.
drop trigger if exists visit_record_versions_append_only on visit_record_versions;
create trigger visit_record_versions_append_only
  before update or delete on visit_record_versions
  for each row execute function visit_record_versions_append_only();

---------------------------------------------------------------- file bin
create table if not exists patient_files_bin (
  -- The file's own id, so a restore puts it back where every link expects it.
  file_id uuid primary key,
  clinic_id uuid not null references clinics(id) on delete cascade,
  -- No foreign key: a bin row outlives a removed patient, so its bytes are still purged on time.
  patient_id uuid not null,
  file_name text not null,
  -- The patient_files row as it was.
  row jsonb not null,
  -- Every storage object behind it (a DICOM study is several), for the purge.
  paths text[] not null default '{}',
  deleted_by uuid references users(id) on delete set null,
  deleted_at timestamptz not null default now()
);
create index if not exists patient_files_bin_deleted_idx on patient_files_bin (deleted_at);
create index if not exists patient_files_bin_patient_idx on patient_files_bin (clinic_id, patient_id);

alter table patient_files_bin enable row level security;
drop policy if exists tenant_isolation on patient_files_bin;
create policy tenant_isolation on patient_files_bin for all to clinicos_app
  using (app_is_admin() or clinic_id = app_clinic_id())
  with check (app_is_admin() or clinic_id = app_clinic_id());

grant select, insert, update, delete on patient_files_bin to clinicos_app;
