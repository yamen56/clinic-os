"use server";

import { revalidatePath } from "next/cache";
import { AuthError, can, requireClinic } from "@/lib/auth";
import { inClinic } from "@/lib/clinic-api";
import { withSystem } from "@/lib/db";
import { audit } from "@/lib/audit";
import { checkNationalId, findOrCreatePatient, nationalIdOf } from "@/lib/patients";
import type { PoolClient } from "pg";
import { normalizePhone } from "@/lib/phone";
import { storedPaths } from "@/lib/imaging/ingest";
import { emitTrigger } from "@/lib/triggers";
import { asReferral, cleanReferralNote } from "@/lib/referral";
import {
  createNote,
  defaultCategoryId,
  loadNoteHistory,
  setNoteAppointment,
} from "@/lib/notes";

/**
 * What the new-patient form asks besides the name and the phone (2026-10-28):
 * the things that identify the person — gender, date of birth, the national
 * number — and whatever the clinic itself made required in Settings → Fields.
 * Yamen: adding a patient should "align well with all the needed fields",
 * rather than leave half of them for somebody to remember on the file.
 *
 * Absent from callers that add a patient on the way to something else (the
 * waitlist): they send a name and a phone, as before, and nothing is required
 * of them.
 */
type PatientExtras = {
  gender?: "male" | "female" | "";
  birthDate?: string;
  nationalId?: string;
  /** The clinic's own fields, by storage key. */
  custom?: Record<string, string | boolean | null>;
  /** Where they came from (0128), and who referred them. */
  referralSource?: string | null;
  referralNote?: string | null;
};

/** The clinic's patient fields the form must ask for, by the key the form uses. */
async function requiredPatientFields(c: PoolClient, clinicId: string) {
  const r = await c.query(
    `select key, storage_key, source_column from patient_field_definitions
      where clinic_id = $1 and scope = 'patient' and is_required and not hidden and show_in_profile`,
    [clinicId]
  );
  return r.rows as { key: string; storage_key: string | null; source_column: string | null }[];
}

export async function createPatientAction(
  slug: string,
  data: { fullName: string; phone: string } & PatientExtras
): Promise<{ id?: string; existing?: boolean; error?: string; other?: string; field?: string }> {
  const access = await requireClinic(slug);
  if (!can(access, "patients")) return { error: "forbidden" };
  const name = data.fullName.trim();
  if (!name) return { error: "name_required" };
  if (data.phone.trim() && !normalizePhone(data.phone)) return { error: "invalid_phone" };
  const birthDate = /^\d{4}-\d{2}-\d{2}$/.test(data.birthDate ?? "") ? data.birthDate! : null;
  if (birthDate && birthDate > new Date().toISOString().slice(0, 10)) return { error: "invalid_birth_date" };
  const gender = data.gender === "male" || data.gender === "female" ? data.gender : null;
  const referral = asReferral(data.referralSource);
  // The national number is checked here as on the file: a typo is a claim an insurer rejects later.
  const nid = checkNationalId(data.nationalId ?? "");
  if ("error" in nid) return { error: nid.error };

  return inClinic(access, async (c) => {
    /*
      The clinic's required fields, checked only for the form that shows them —
      the one that sends `custom`. Before anything is written, so a refusal
      never leaves half a patient behind.
    */
    if (data.custom !== undefined) {
      /*
        Not the phone. Every clinic was seeded with it marked required (0010),
        for its documents, and a patient with no phone — a child, a walk-in —
        has always been addable here; the clinic did not choose to change that.
      */
      const given: Record<string, unknown> = {
        birth_date: birthDate,
        gender,
      };
      for (const f of await requiredPatientFields(c, access.clinicId)) {
        const v = f.source_column
          ? given[f.source_column]
          : f.key === "patient.national_id"
            ? nid.value
            : data.custom[f.storage_key ?? f.key.replace(/^patient\./, "")];
        if (f.source_column === "full_name") continue;
        if (v === undefined && f.source_column) continue; // a column this form does not ask for
        if (v === null || v === undefined || (typeof v === "string" && !v.trim())) return { error: "required", field: f.key };
      }
    }
    const nationalNo = nationalIdOf(nid.value);
    if (nationalNo) {
      const dup = await c.query(
        `select full_name from patients
          where clinic_id = $1 and national_id = $2 and merged_into is null limit 1`,
        [access.clinicId, nationalNo]
      );
      if (dup.rowCount) return { error: "national_id_taken", other: dup.rows[0].full_name as string };
    }
    /*
      Written onto a patient this form created, and only then. A phone that
      found somebody already here opens their file as it is: what was typed for
      a stranger does not get to overwrite a file somebody else keeps.
    */
    const fillIn = async (id: string) => {
      const custom: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(data.custom ?? {})) {
        if (/^[a-z0-9_]{1,60}$/i.test(k) && v !== null && v !== "") custom[k] = typeof v === "string" ? v.slice(0, 500) : v;
      }
      if (nid.value) custom.national_id = nid.value;
      if (!gender && !birthDate && !referral && !Object.keys(custom).length) return;
      await c.query(
        `update patients
            set gender = coalesce($3, gender), birth_date = coalesce($4::date, birth_date),
                custom_fields = custom_fields || $5::jsonb,
                referral_source = coalesce($6, referral_source), referral_note = coalesce($7, referral_note)
          where id = $1 and clinic_id = $2`,
        [id, access.clinicId, gender, birthDate, JSON.stringify(custom), referral, referral ? cleanReferralNote(data.referralNote) : null]
      );
    };

    if (!data.phone.trim()) {
      const r = await c.query(
        `insert into patients (clinic_id, full_name, source, created_by) values ($1, $2, 'staff', $3) returning id`,
        [access.clinicId, name, access.session.user.id]
      );
      await fillIn(r.rows[0].id as string);
      await audit(c, {
        clinicId: access.clinicId,
        userId: access.session.user.id,
        impersonatedBy: access.session.impersonatedBy,
        action: "patient.create",
        entity: "patient",
        entityId: r.rows[0].id,
      });
      /*
        Fires even with no phone. A welcome message will skip itself for want of
        a number, but an automation on this trigger may equally tag the file or
        raise a task, and those are still owed.
      */
      await emitTrigger(c, access.clinicId, "patient_created", {
        patientId: r.rows[0].id,
        source: "staff",
      });
      return { id: r.rows[0].id as string };
    }
    const result = await findOrCreatePatient(c, access.clinicId, {
      phone: data.phone,
      fullName: name,
      source: "staff",
      // Somebody filling in this form for a number they archived means to have
      // that patient back, under the name they just typed.
      restoreArchived: true,
      createdBy: access.session.user.id,
    });
    if (result.created) {
      await fillIn(result.id);
      await audit(c, {
        clinicId: access.clinicId,
        userId: access.session.user.id,
        impersonatedBy: access.session.impersonatedBy,
        action: "patient.create",
        entity: "patient",
        entityId: result.id,
      });
      /*
        Only on creation, and only from here — which is the point. This action is
        one patient typed by one person, so a welcome message is a greeting. A
        bulk import reaches `findOrCreatePatient` directly and emits nothing,
        because greeting four hundred numbers at once is how a WhatsApp number
        gets banned.
      */
      await emitTrigger(c, access.clinicId, "patient_created", {
        patientId: result.id,
        source: "staff",
      });
    }
    return { id: result.id, existing: !result.created };
  });
}

/**
 * Opens the WhatsApp thread for a patient, creating it if there is none.
 *
 * Staff could previously only reply. The send route takes a conversation id, and
 * a conversation only came into existence when the patient wrote in — so the one
 * patient who most needs a message, the one just added, was the one nobody could
 * message. The clinic's workaround was wa.me, which sends from the phone and
 * leaves the platform knowing nothing about it.
 *
 * Nothing new is being invented here: `queueWhatsAppMessage` already opens a
 * conversation on demand for every automated sender. This gives staff the same
 * door.
 */
export async function openConversationAction(
  slug: string,
  patientId: string
): Promise<{ id?: string; error?: string }> {
  const access = await requireClinic(slug);
  if (!can(access, "conversations")) return { error: "forbidden" };

  return inClinic(access, async (c) => {
    const p = await c.query(
      // Their own number, or their family contact's for a child with none (0127) — whose thread it then is.
      `select patient_reach_phone(id) as phone_e164 from patients where id = $1 and clinic_id = $2 and merged_into is null`,
      [patientId, access.clinicId]
    );
    if (!p.rowCount) return { error: "not_found" };
    const phone = p.rows[0].phone_e164 as string | null;
    if (!phone) return { error: "no_phone" };

    const conv = await c.query(
      `insert into conversations (clinic_id, phone_e164, patient_id)
       values ($1, $2, coalesce((select id from patients where clinic_id = $1 and phone_e164 = $2 and merged_into is null limit 1), $3))
       on conflict (clinic_id, phone_e164)
       do update set patient_id = coalesce(conversations.patient_id, excluded.patient_id)
       returning id`,
      [access.clinicId, phone, patientId]
    );
    return { id: conv.rows[0].id as string };
  });
}

export async function addTagAction(slug: string, patientId: string, tag: string) {
  const access = await requireClinic(slug);
  if (!can(access, "patients")) return;
  const clean = tag.trim().replace(/\s+/g, " ").slice(0, 40);
  if (!clean) return;
  await inClinic(access, async (c) => {
    const added = await c.query(
      `update patients set tags = array_append(tags, $2)
       where id = $1 and clinic_id = $3 and not ($2 = any(tags))`,
      [patientId, clean, access.clinicId]
    );
    /*
      Tagging a patient is how a clinic tells its flows "this one had an
      implant", and a dozen of the specialty flows start on exactly that. Only
      the automations' own tag steps used to announce it, so a tag typed at the
      desk started nothing at all. Announced only when the tag is new to the file.
    */
    if (added.rowCount) await emitTrigger(c, access.clinicId, "tag_added", { patientId, tag: clean });
    /*
      Typing a tag on a patient file is how most of them get created, so the
      catalogue has to adopt it here. Skip this and Settings → Tags shows a
      different vocabulary from the one the patient list is filtering by, and
      the tag nobody can rename is the one everybody actually uses.
    */
    await c.query(
      `insert into clinic_tags (clinic_id, name) values ($1, $2)
       on conflict (clinic_id, name) do nothing`,
      [access.clinicId, clean]
    );
  });
  revalidatePath(`/c/${slug}/patients`);
  revalidatePath(`/c/${slug}/settings/tags`);
}

export async function removeTagAction(slug: string, patientId: string, tag: string) {
  const access = await requireClinic(slug);
  if (!can(access, "patients")) return;
  await inClinic(access, async (c) => {
    const removed = await c.query(
      `update patients set tags = array_remove(tags, $2) where id = $1 and clinic_id = $3 and $2 = any(tags)`,
      [patientId, tag, access.clinicId]
    );
    if (removed.rowCount) await emitTrigger(c, access.clinicId, "tag_removed", { patientId, tag });
  });
  revalidatePath(`/c/${slug}/patients`);
}

export async function addNoteAction(
  slug: string,
  patientId: string,
  body: string,
  categoryId: string | null,
  /** The visit this note is about, when it is about one. */
  appointmentId: string | null = null
): Promise<{ id: string }> {
  const access = await requireClinic(slug);
  if (!can(access, "patients")) throw new AuthError("forbidden");
  return inClinic(access, async (c) => {
    /*
      The appointment has to be this patient's. It arrives from a form, and a
      note filed against someone else's visit would surface on their timeline —
      a patient's clinical note appearing under another patient's appointment is
      the worst kind of bug this app could have.
    */
    let visit = appointmentId;
    if (visit) {
      const ok = await c.query(
        `select 1 from appointments where id = $1 and clinic_id = $2 and patient_id = $3`,
        [visit, access.clinicId, patientId]
      );
      if (!ok.rowCount) visit = null;
    }
    const id = await createNote(c, access.clinicId, {
      patientId,
      authorId: access.session.user.id,
      body,
      categoryId: categoryId ?? (await defaultCategoryId(c, access.clinicId)),
      appointmentId: visit,
    });
    await audit(c, {
      clinicId: access.clinicId,
      userId: access.session.user.id,
      impersonatedBy: access.session.impersonatedBy,
      action: "patient.note.create",
      entity: "patient_note",
      entityId: id,
      detail: { patientId, appointmentId: visit },
    });
    return { id };
  });
}

/** File an existing note against a visit, or take it off one. */
export async function setNoteAppointmentAction(
  slug: string,
  noteId: string,
  appointmentId: string | null
): Promise<{ error?: string }> {
  const access = await requireClinic(slug);
  if (!can(access, "patients")) return { error: "forbidden" };
  return inClinic(access, async (c) => {
    const ok = await setNoteAppointment(c, access.clinicId, noteId, appointmentId);
    if (!ok) return { error: "not_found" };
    await audit(c, {
      clinicId: access.clinicId,
      userId: access.session.user.id,
      impersonatedBy: access.session.impersonatedBy,
      action: appointmentId ? "patient.note.link_visit" : "patient.note.unlink_visit",
      entity: "patient_note",
      entityId: noteId,
      detail: { appointmentId },
    });
    revalidatePath(`/c/${slug}/patients`);
    return {};
  });
}

/** The versions of one note, oldest first. The first row is the original. */
export async function noteHistoryAction(
  slug: string,
  noteId: string
): Promise<{ id: string; body: string; author: string | null; created_at: string }[]> {
  const access = await requireClinic(slug);
  if (!can(access, "patients")) return [];
  return inClinic(access, (c) =>
    loadNoteHistory(c, access.clinicId, noteId).then((rows) =>
      JSON.parse(JSON.stringify(rows))
    )
  );
}

/**
 * Categories are clinic-defined, and managed from the patient file rather than
 * a settings screen — the moment you want a new one is the moment you are
 * writing a note that does not fit the existing ones.
 *
 * Gated on `patients.categories` rather than `patients`, because this edits the
 * list the whole clinic files against and not one patient's record. Writing a
 * note stays on `patients`; inventing or removing a category does not.
 */
export async function saveNoteCategoryAction(
  slug: string,
  input: { id?: string; name: string; nameAr?: string; color?: string; active?: boolean }
): Promise<{ error?: string; id?: string }> {
  const access = await requireClinic(slug);
  if (!can(access, "patients.categories")) return { error: "forbidden" };
  const name = input.name.trim().slice(0, 60);
  if (!name) return { error: "invalid" };
  const color = /^#[0-9a-fA-F]{6}$/.test(input.color ?? "") ? input.color! : "#6989a6";

  return inClinic(access, async (c) => {
    if (input.id) {
      const r = await c.query(
        `update note_categories set name = $3, name_ar = $4, color = $5, active = $6
         where id = $1 and clinic_id = $2`,
        [input.id, access.clinicId, name, input.nameAr?.trim() || null, color, input.active !== false]
      );
      if (!r.rowCount) return { error: "not_found" };
      revalidatePath(`/c/${slug}/patients`);
      return { id: input.id };
    }
    const r = await c.query(
      `insert into note_categories (clinic_id, name, name_ar, color, sort)
       values ($1, $2, $3, $4,
               (select coalesce(max(sort), 0) + 10 from note_categories where clinic_id = $1))
       returning id`,
      [access.clinicId, name, input.nameAr?.trim() || null, color]
    );
    revalidatePath(`/c/${slug}/patients`);
    return { id: r.rows[0].id as string };
  });
}

/**
 * Remove a category from the clinic's list.
 *
 * The notes filed under it are kept. `patient_notes.category_id` and the
 * version history behind it are both `on delete set null` (migration 0037), so
 * they become unfiled rather than disappearing — which is the only acceptable
 * behaviour for a clinical record, and the reason this can exist at all.
 *
 * The seeded categories go too. `is_system` was introduced to keep 'Clinical'
 * and 'Administrative' from being deleted, on the reasoning that every note
 * written before that migration pointed at one of them — but that is exactly
 * what the `set null` handles, and a list where two of the rows have no delete
 * button reads as broken rather than as protected. The flag stays on the row as
 * a record of where it came from; it no longer decides this.
 */
export async function deleteNoteCategoryAction(
  slug: string,
  id: string
): Promise<{ error?: string }> {
  const access = await requireClinic(slug);
  if (!can(access, "patients.categories")) return { error: "forbidden" };

  return inClinic(access, async (c) => {
    const row = (
      await c.query(`select name from note_categories where id = $1 and clinic_id = $2`, [
        id,
        access.clinicId,
      ])
    ).rows[0] as { name: string } | undefined;
    if (!row) return { error: "not_found" };

    // How many notes are about to become unfiled, recorded before the delete
    // makes it unanswerable. This is shared vocabulary, so the log is the only
    // way to find out afterwards who removed it and what it cost.
    const affected = (
      await c.query(
        `select count(*)::int as n from patient_notes where clinic_id = $1 and category_id = $2`,
        [access.clinicId, id]
      )
    ).rows[0].n as number;

    await c.query(`delete from note_categories where id = $1 and clinic_id = $2`, [
      id,
      access.clinicId,
    ]);

    await audit(c, {
      clinicId: access.clinicId,
      userId: access.session.user.id,
      impersonatedBy: access.session.impersonatedBy,
      action: "note_category.delete",
      entity: "note_category",
      entityId: id,
      detail: { name: row.name, notesUnfiled: affected },
    });
    revalidatePath(`/c/${slug}/patients`);
    return {};
  });
}

/*
  There is no deleteNoteAction, and its absence is the feature.

  A patient note is a clinical record: the thing you most want to remove is
  usually the thing that most needs to still be there. Corrections go through
  saveNoteVersion, which keeps what the note said before — see lib/notes.ts.
*/

/**
 * Deleting a patient's file moves it to the bin (migration 0134): the row is
 * kept whole and its bytes stay in storage for 30 days, so an owner can put it
 * back from the Activity log. The worker removes both after that
 * (worker/file-bin.ts). To the person deleting it, it is gone.
 */
export async function deletePatientFileAction(slug: string, fileId: string) {
  const access = await requireClinic(slug);
  if (!can(access, "patients")) return;
  await inClinic(access, async (c) => {
    const r = await c.query<{ patient_id: string; file_name: string; storage_path: string; dicom: unknown }>(
      `with gone as (delete from patient_files where id = $1 and clinic_id = $2 returning *),
            kept as (
              insert into patient_files_bin (file_id, clinic_id, patient_id, file_name, row, deleted_by)
              select g.id, g.clinic_id, g.patient_id, g.file_name, to_jsonb(g), $3 from gone g
              on conflict (file_id) do nothing
            )
       select patient_id, file_name, storage_path, dicom from gone`,
      [fileId, access.clinicId, access.session.user.id]
    );
    const row = r.rows[0];
    if (!row) return;
    // A DICOM file is its preview and every original behind it: the purge needs them all.
    await c.query(`update patient_files_bin set paths = $2 where file_id = $1`, [
      fileId,
      storedPaths(row as Parameters<typeof storedPaths>[0]),
    ]);
    await audit(c, {
      clinicId: access.clinicId,
      userId: access.session.user.id,
      impersonatedBy: access.session.impersonatedBy,
      action: "patient.file.delete",
      entity: "patient_file",
      entityId: fileId,
      detail: { patientId: row.patient_id, name: row.file_name },
    });
  });
}

/**
 * Puts a deleted file back where it was, from the bin (0134), within its 30
 * days. Behind the Activity log's capability and the patients one: it is the
 * owner's undo, not the desk's.
 *
 * Read and written with the system role, every statement naming the clinic:
 * the row's links (who uploaded it, its device, its appointment, the file it
 * was edited from) are checked against tables the clinic role cannot read
 * whole, and any that no longer exist come back empty rather than failing.
 */
export async function restorePatientFileAction(
  slug: string,
  fileId: string
): Promise<{ ok: true } | { error: "gone" | "patient_gone" | "forbidden" }> {
  const access = await requireClinic(slug);
  if (!can(access, "settings.audit") || !can(access, "patients")) return { error: "forbidden" };
  const res = await withSystem(async (c) => {
    const bin = (
      await c.query<{ patient_id: string; file_name: string; patient_ok: boolean }>(
        `select b.patient_id, b.file_name,
                exists (select 1 from patients p where p.id = b.patient_id and p.clinic_id = b.clinic_id) as patient_ok
           from patient_files_bin b
          where b.file_id = $1 and b.clinic_id = $2
          for update`,
        [fileId, access.clinicId]
      )
    ).rows[0];
    if (!bin) return { ok: false as const, error: "gone" as const };
    if (!bin.patient_ok) return { ok: false as const, error: "patient_gone" as const };
    await c.query(
      `with b as (delete from patient_files_bin where file_id = $1 and clinic_id = $2 returning row)
       insert into patient_files
       select (jsonb_populate_record(
                 null::patient_files,
                 b.row || jsonb_build_object(
                   'uploaded_by', (select u.id from users u where u.id = (b.row->>'uploaded_by')::uuid),
                   'device_id', (select d.id from clinic_devices d where d.id = (b.row->>'device_id')::uuid and d.clinic_id = $2),
                   'appointment_id', (select a.id from appointments a where a.id = (b.row->>'appointment_id')::uuid and a.clinic_id = $2),
                   'edited_from', (select f.id from patient_files f where f.id = (b.row->>'edited_from')::uuid and f.clinic_id = $2)
                 )
               )).*
         from b`,
      [fileId, access.clinicId]
    );
    await audit(c, {
      clinicId: access.clinicId,
      userId: access.session.user.id,
      impersonatedBy: access.session.impersonatedBy,
      action: "patient.file.restore",
      entity: "patient_file",
      entityId: fileId,
      detail: { patientId: bin.patient_id, name: bin.file_name },
    });
    return { ok: true as const, patientId: bin.patient_id };
  });
  if (!res.ok) return { error: res.error };
  revalidatePath(`/c/${slug}/settings/activity`);
  revalidatePath(`/c/${slug}/patients/${res.patientId}`);
  return { ok: true };
}

export async function setPatientStatusAction(
  slug: string,
  patientId: string,
  status: "lead" | "active" | "archived"
) {
  const access = await requireClinic(slug);
  if (!can(access, "patients")) return;
  await inClinic(access, async (c) => {
    await c.query(`update patients set status = $2 where id = $1 and clinic_id = $3`, [
      patientId,
      status,
      access.clinicId,
    ]);
    await audit(c, {
      clinicId: access.clinicId,
      userId: access.session.user.id,
      impersonatedBy: access.session.impersonatedBy,
      action: "patient.status",
      entity: "patient",
      entityId: patientId,
      detail: { status },
    });
  });
  revalidatePath(`/c/${slug}/patients`);
}

/**
 * Merge tool: moves everything from `duplicateId` into `keepId`, keeps both
 * phone numbers on the surviving file, marks the duplicate as merged.
 */
export async function mergePatientsAction(
  slug: string,
  keepId: string,
  duplicateId: string
): Promise<{ error?: string }> {
  const access = await requireClinic(slug);
  if (!can(access, "patients.merge")) return { error: "forbidden" };
  if (keepId === duplicateId) return { error: "self" };
  return inClinic(access, async (c) => {
    const both = await c.query(
      `select id, phone_e164, secondary_phone_e164, extra_phones, tags, custom_fields, notes_summary, whatsapp_name, birth_date, gender, last_visit_at
       from patients where clinic_id = $1 and id = any($2::uuid[]) and merged_into is null for update`,
      [access.clinicId, [keepId, duplicateId]]
    );
    if (both.rowCount !== 2) return { error: "not_found" };
    const keep = both.rows.find((r) => r.id === keepId)!;
    const dup = both.rows.find((r) => r.id === duplicateId)!;

    /*
      Both files in the same automation at once — a welcome flow that started
      for each when they were added. Moved as they are, the duplicate's run
      would be a second live run of one flow for one patient, which
      automation_runs_dedupe refuses, and the whole merge failed with it
      (found 2026-11-21: qa-phase2's merge). The kept file's run carries on; the
      duplicate's is closed the way the dedupe migration closed its doubles.
    */
    await c.query(
      `update automation_runs d set status = 'cancelled', finished_at = now(), error = 'duplicate'
        where d.clinic_id = $3 and d.patient_id = $2 and d.status in ('running', 'waiting')
          and exists (
            select 1 from automation_runs k
             where k.clinic_id = $3 and k.patient_id = $1 and k.automation_id = d.automation_id
               and k.status in ('running', 'waiting')
               and k.appointment_id is not distinct from d.appointment_id
               and k.invoice_id is not distinct from d.invoice_id
               and k.document_id is not distinct from d.document_id
               and k.conversation_id is not distinct from d.conversation_id
          )`,
      [keepId, duplicateId, access.clinicId]
    );

    // Re-point every child record
    for (const [table, col] of [
      ["patient_notes", "patient_id"],
      ["patient_files", "patient_id"],
      // A prescription is part of the record; left behind it would sit on the
      // tombstone, where nobody can open it.
      ["prescriptions", "patient_id"],
      // Sick leaves, reports and referrals (0123), for the same reason.
      ["medical_letters", "patient_id"],
      // The dental chart is the record too; its history follows its entries.
      ["chart_marks", "patient_id"],
      // Its cases, the steps of its treatments, and the plan items booked into visits.
      ["treatment_cases", "patient_id"],
      // What each visit was (0108); what was done at it is chart_marks, above.
      ["visit_records", "patient_id"],
      ["chart_mark_steps", "patient_id"],
      ["appointment_items", "patient_id"],
      ["lab_cases", "patient_id"],
      // The face chart's packages: what they bought, and the sessions left.
      ["patient_packages", "patient_id"],
      ["imaging_requests", "patient_id"],
      ["appointments", "patient_id"],
      // The repeating series those visits belong to (0126).
      ["appointment_series", "patient_id"],
      ["invoices", "patient_id"],
      ["payments", "patient_id"],
      ["tasks", "patient_id"],
      ["automation_runs", "patient_id"],
    ] as const) {
      await c.query(`update ${table} set ${col} = $1 where ${col} = $2 and clinic_id = $3`, [
        keepId,
        duplicateId,
        access.clinicId,
      ]);
    }
    // Conversations: keep is authoritative; duplicate's threads point to keep
    await c.query(
      `update conversations set patient_id = $1 where patient_id = $2 and clinic_id = $3`,
      [keepId, duplicateId, access.clinicId]
    );
    /*
      The family (0127): the surviving file takes the duplicate's place in its
      family when it has none of its own, contact and all. The duplicate leaves
      its family either way; one left with a single member is dissolved.
    */
    const dupFamily = (
      await c.query(`select family_id from patients where id = $1 and clinic_id = $2`, [duplicateId, access.clinicId])
    ).rows[0]?.family_id as string | null;
    if (dupFamily) {
      await c.query(
        `update patients k set family_id = d.family_id, family_role = coalesce(k.family_role, d.family_role)
           from patients d where k.id = $1 and d.id = $2 and k.family_id is null`,
        [keepId, duplicateId]
      );
      await c.query(`update patients set family_id = null, family_role = null where id = $1`, [duplicateId]);
      await c.query(
        `update patient_families f
            set contact_patient_id = case
              when exists (select 1 from patients k where k.id = $1 and k.family_id = f.id) then $1
              else (select m.id from patients m where m.family_id = f.id and m.merged_into is null and m.phone_e164 is not null
                     order by m.created_at limit 1) end
          where f.id = $3 and f.clinic_id = $4 and (f.contact_patient_id = $2 or f.contact_patient_id is null)`,
        [keepId, duplicateId, dupFamily, access.clinicId]
      );
      const left = (await c.query(`select count(*)::int as n from patients where family_id = $1 and merged_into is null and id <> $2`, [dupFamily, duplicateId])).rows[0].n as number;
      if (left < 2) {
        await c.query(`update patients set family_id = null, family_role = null where family_id = $1`, [dupFamily]);
        await c.query(`delete from patient_families where id = $1 and clinic_id = $2`, [dupFamily, access.clinicId]);
      }
    }

    // Merge identity: all numbers stay reachable on the surviving file
    const phones = new Set<string>(
      [
        keep.phone_e164,
        keep.secondary_phone_e164,
        ...(keep.extra_phones ?? []),
        dup.phone_e164,
        dup.secondary_phone_e164,
        ...(dup.extra_phones ?? []),
      ].filter(Boolean)
    );
    phones.delete(keep.phone_e164);
    const secondary = keep.secondary_phone_e164 ?? [...phones][0] ?? null;
    if (secondary) phones.delete(secondary);

    const tags = [...new Set([...(keep.tags ?? []), ...(dup.tags ?? [])])];
    const customFields = { ...(dup.custom_fields ?? {}), ...(keep.custom_fields ?? {}) };
    const notesSummary = [keep.notes_summary, dup.notes_summary].filter(Boolean).join("\n").trim();

    await c.query(
      `update patients set
         secondary_phone_e164 = $2, extra_phones = $3, tags = $4, custom_fields = $5,
         notes_summary = $6,
         whatsapp_name = coalesce(whatsapp_name, $7),
         birth_date = coalesce(birth_date, $8),
         gender = coalesce(gender, $9),
         last_visit_at = nullif(
           greatest(coalesce(last_visit_at, 'epoch'::timestamptz), coalesce($10::timestamptz, 'epoch'::timestamptz)),
           'epoch'::timestamptz
         )
       where id = $1`,
      [
        keepId,
        secondary,
        [...phones],
        tags,
        JSON.stringify(customFields),
        notesSummary,
        dup.whatsapp_name,
        dup.birth_date,
        dup.gender,
        dup.last_visit_at,
      ]
    );
    // Free the unique phone slot, then tombstone the duplicate
    await c.query(
      `update patients set merged_into = $1, phone_e164 = null, status = 'archived' where id = $2`,
      [keepId, duplicateId]
    );
    await audit(c, {
      clinicId: access.clinicId,
      userId: access.session.user.id,
      impersonatedBy: access.session.impersonatedBy,
      action: "patient.merge",
      entity: "patient",
      entityId: keepId,
      detail: { duplicateId, phones: [...phones] },
    });
    return {};
  });
}

/*
  Custom field definitions moved to `patient_field_definitions` and now live in
  `settings/fields/actions.ts`. They had to move: the same rows have to drive the
  patient form, the merge-variable picker and the document preview, and two
  tables would have meant two truths. The old `custom_field_defs` rows were
  copied across by migration 0010 and are no longer read.
*/
