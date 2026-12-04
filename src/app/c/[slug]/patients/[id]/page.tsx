import { notFound, redirect } from "next/navigation";
import { guardCap } from "@/lib/guard";
import { isUuid } from "@/lib/uuid";
import { inClinic } from "@/lib/clinic-api";
import { inOrder } from "@/lib/db";
import { loadDocumentList } from "@/lib/esign/queries";
import { PatientProfile } from "./profile-client";
import { can } from "@/lib/auth";
import { invoiceDaySql, invoiceScopeSql } from "@/lib/invoice-scope";
import { appointmentAttachedSql } from "@/lib/appointment-history";
import { countryFromClinic } from "@/lib/phone";
import { PATIENT_PRESCRIPTIONS_JSON } from "@/lib/prescriptions";
import { PATIENT_LETTERS_JSON } from "@/lib/medical-letters";
import { auditView } from "@/lib/audit";
import { DateTime } from "luxon";
import { loadDentalChart } from "@/lib/charts/dental/db";
import { loadFaceChart } from "@/lib/charts/face/db";
import { loadNoteFeed } from "@/lib/note-feed";
import { loadTreatment } from "@/lib/treatment/db";
import { loadFamily } from "@/lib/families";
import type { PoolClient } from "pg";
import { hintWords, nameWords } from "@/lib/imaging/ingest";
import { clinicSpecialties } from "@/lib/specialties";
import { profileFor } from "@/lib/specialty-profile";

export default async function PatientProfilePage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string; id: string }>;
  searchParams: Promise<{ tab?: string }>;
}) {
  const { slug, id } = await params;
  if (!isUuid(id)) notFound();
  // A notification can open the file on a tab — "a prescription was sent in
  // your name" lands on the prescriptions, not the overview.
  const { tab } = await searchParams;
  const access = await guardCap(slug, "patients");
  /*
    The patient's own invoices, filtered the same way the invoice list is.

    This is the least comfortable place the filter lands, and it is here on
    purpose: without it the file would list an invoice that redirects when you
    click it, because `/invoices/[id]` is filtered. The cost is real — a doctor
    no longer sees that their patient still owes for a colleague's work — and if
    that turns out to matter more at the desk than the filter does, these are
    the two queries to unscope.
  */
  const invScope = invoiceScopeSql(access, "i", 3);
  /*
    Without `invoices.history` (2026-11-20) the file lists today's invoices and
    any still to be paid — what the desk has to collect — and not the paid
    history, the same set `/invoices/[id]` will open for them.
  */
  const invDay = invoiceDaySql(access, "i", 3 + invScope.params.length, { owedToo: true });

  /*
    The sections of the app this member is allowed into, decided once here and
    obeyed twice: the queries below skip what they may not see, and the client
    hides the tab and the button that would have led there.

    Both halves matter, and the query half matters more. Hiding a tab while
    still shipping the rows means the patient's invoice totals are sitting in
    the page payload of somebody who was deliberately denied Invoices, which is
    the same leak with a nicer paint job.
  */
  const caps = {
    conversations: can(access, "conversations"),
    calendar: can(access, "calendar"),
    documents: can(access, "documents"),
    invoices: can(access, "invoices"),
    exportPatient: can(access, "patients.export"),
    manageCategories: can(access, "patients.categories"),
    /** Write, send and repeat. Reading the ones already written is `patients`. */
    prescriptions: can(access, "patients.prescriptions"),
    merge: can(access, "patients.merge"),
    insurance: can(access, "insurance"),
    /** The whole trail behind the Recent activity card: Settings → Activity log, filtered to this patient. */
    activityLog: can(access, "settings.audit"),
  };
  const none = { rows: [] as Record<string, unknown>[] };

  const data = await inClinic(access, async (c) => {
    /*
      The prescriptions ride inside this select rather than as another query
      below: everything here shares one connection, where each statement is a
      round trip in series whatever Promise.all suggests.
    */
    const row = (
      await c.query(
        // The cover's end date as text: a `date` read through node-pg is a JS Date in
        // the server's zone, which moves it by a day west of the clinic.
        `select p.*, p.insurance_valid_until::text as cover_until, ${PATIENT_PRESCRIPTIONS_JSON} as __prescriptions,
                ${PATIENT_LETTERS_JSON} as __letters,
                -- Who typed this patient in, as the clinic knows them: the
                -- header says "Lina · Reception", not "staff".
                (select json_build_object('name', u.full_name, 'title', cm.title, 'role', cm.role, 'owner', coalesce(cm.is_owner, false))
                   from users u left join clinic_members cm on cm.user_id = u.id and cm.clinic_id = p.clinic_id
                  where u.id = p.created_by) as added_by
           from patients p where p.id = $1 and p.clinic_id = $2`,
        [id, access.clinicId]
      )
    ).rows[0];
    if (!row) return null;
    const { __prescriptions: prescriptions, __letters: letters, ...p } = row;
    // The dental chart is a module the agency switches on for a clinic that charts teeth;
    // the face chart, for an aesthetic clinic.
    const dental = access.clinic.features.dental;
    const face = access.clinic.features.aesthetic;
    if (p.merged_into) return { mergedInto: p.merged_into as string };
    await auditView(c, {
      clinicId: access.clinicId,
      userId: access.session.user.id,
      impersonatedBy: access.session.impersonatedBy,
      action: "patient.view",
      entity: "patient",
      entityId: id,
    });

    const [notes, files, appointments, invoices, conversation, defs, activity, balance, documents, templates, clinicTags, insurers, noteCategories, dentalDoctors] =
      await inOrder([
        () => c.query(
          /*
            Every column qualified, across the joins to users, appointments and
            services alike — all of those tables carry a `created_at`, and a bare
            one here is the ambiguity that once took down the template editor.
          */
          `select n.id, n.body, n.category_id, n.created_at, n.edited_at,
                  n.audio_path, n.audio_mime, n.audio_seconds,
                  u.full_name as author, e.full_name as edited_by_name,
                  (select count(*)::int from patient_note_versions v where v.note_id = n.id) as version_count,
                  n.appointment_id,
                  a.starts_at as appointment_starts_at,
                  case when a.id is null then null else appointment_service_names(a.id, false) end as appointment_service,
                  case when a.id is null then null else appointment_service_names(a.id, true) end as appointment_service_ar
           from patient_notes n
           left join users u on u.id = n.author_id
           left join users e on e.id = n.edited_by
           left join appointments a on a.id = n.appointment_id
           left join services s on s.id = a.service_id
           where n.patient_id = $1 and n.clinic_id = $2 order by n.created_at desc limit 100`,
          [id, access.clinicId]
        ),
        () => c.query(
          `select f.id, f.file_name, f.mime_type, f.size_bytes, f.kind, f.created_at, f.teeth, f.view, f.edited_from, f.appointment_id, d.name as device_name,
                  case when f.dicom is null then null else jsonb_build_object(
                    'modality', f.dicom->>'modality', 'instances', jsonb_array_length(f.dicom->'instances')) end as dicom
             from patient_files f left join clinic_devices d on d.id = f.device_id
            where f.patient_id = $1 and f.clinic_id = $2 order by f.created_at desc`,
          [id, access.clinicId]
        ),
        () => caps.calendar
          ? c.query(
              `select a.id, a.starts_at, a.ends_at, a.status, a.source,
                      appointment_service_names(a.id, false) as service_name, appointment_service_names(a.id, true) as service_name_ar,
                      u.full_name as doctor_name,
                      -- Every service it was booked for (0106), the first one first: what the visit's record offers to confirm.
                      array(select x.service_id::text
                              from (select a.service_id, 0 as ord where a.service_id is not null
                                    union all
                                    select e.service_id, 1 + e.sort from appointment_extra_services e where e.appointment_id = a.id) x
                             order by x.ord) as service_ids,
                      -- Where they are today, for the banner over the file while they are in the clinic.
                      a.arrived_at, a.seated_at, a.doctor_member_id, a.service_id, s.duration_min as service_duration_min,
                      rm.name as room_name, rm.name_ar as room_name_ar,
                      -- Everything else the visit holds, for its row in the Appointments tab (2026-11-15: "all of the details").
                      a.ends_at, a.finished_at, a.walk_in, a.notes, a.intake_answers, a.created_at,
                      a.next_visit_days, a.next_visit_none, a.desk_note, a.handed_off_at, a.late_min,
                      cb.full_name as created_by_name, bl.name as booking_link_name,
                      -- One of a repeating series (0126): which of those still standing, and of how many.
                      case when a.series_id is not null and a.status <> 'cancelled' then
                        (select count(*)::int from appointments s2 where s2.series_id = a.series_id and s2.status <> 'cancelled' and s2.starts_at <= a.starts_at) end as series_no,
                      case when a.series_id is not null and a.status <> 'cancelled' then
                        (select count(*)::int from appointments s2 where s2.series_id = a.series_id and s2.status <> 'cancelled') end as series_total,
                      -- A cancelled visit nothing was written under may be deleted from the file (2026-11-20).
                      (a.status = 'cancelled' and not ${appointmentAttachedSql("a")}) as deletable
               from appointments a
               left join services s on s.id = a.service_id
               left join clinic_members m on m.id = a.doctor_member_id
               left join users u on u.id = m.user_id
               left join clinic_rooms rm on rm.id = a.room_id
               left join users cb on cb.id = a.created_by
               left join booking_links bl on bl.id = a.booking_link_id
               where a.patient_id = $1 and a.clinic_id = $2 order by a.starts_at desc limit 50`,
              [id, access.clinicId]
            )
          : none,
        () => caps.invoices
          ? c.query(
              `select i.id, i.number, i.title, i.status, i.total, i.amount_paid, i.created_at, i.appointment_id,
                      i.insurer_amount, i.claim_status, i.issue_date::text as issue_day, ins.name as insurer_name,
                      -- What the invoice is for when nobody gave it a title: its first line, and how many follow.
                      it.first_item, coalesce(it.item_count, 0) as item_count
               from invoices i left join insurers ins on ins.id = i.insurer_id
               left join lateral (
                 select (array_agg(ii.description order by ii.sort, ii.id))[1] as first_item, count(*)::int as item_count
                 from invoice_items ii where ii.invoice_id = i.id
               ) it on true
               where i.patient_id = $1 and i.clinic_id = $2${invScope.sql}${invDay.sql}
               order by i.issue_date desc nulls last, i.created_at desc limit 50`,
              [id, access.clinicId, ...invScope.params, ...invDay.params]
            )
          : none,
        () => caps.conversations
          ? c.query(
              `select cv.id,
                      (select json_agg(x) from (
                         select m.id, m.direction, m.sender_kind, m.body, m.msg_type, m.created_at
                         from messages m where m.conversation_id = cv.id order by m.created_at desc limit 30
                      ) x) as msgs
               from conversations cv where cv.patient_id = $1 and cv.clinic_id = $2
               order by cv.last_message_at desc nulls last limit 1`,
              [id, access.clinicId]
            )
          : none,
        // The clinic's own field definitions drive this form, the template
        // variable picker and the document preview from one place, so a field
        // renamed in settings is renamed here without a second thought.
        () => c.query(
          `select id, key, label, label_ar, field_type, options, is_required,
                  storage_key, source_column
           from patient_field_definitions
           where clinic_id = $1 and scope = 'patient' and not hidden and show_in_profile
           order by display_order, label`,
          [access.clinicId]
        ),
        () => c.query(
          `select al.action, al.created_at, al.detail, u.full_name as actor
           from audit_log al left join users u on u.id = al.user_id
           where al.clinic_id = $1 and al.entity = 'patient' and al.entity_id = $2
           order by al.created_at desc limit 40`,
          [access.clinicId, id]
        ),
        () => caps.invoices
          ? c.query(
              /*
                What the patient still owes, drafts included: an invoice not
                sent yet is still the whole price of a treatment being paid
                off over the visits (recordPatientPaymentAction pays it too).
              */
              `select coalesce(sum(i.total - i.amount_paid), 0) as due from invoices i
               where i.patient_id = $1 and i.clinic_id = $2 and i.status in ('draft', 'sent', 'partially_paid')
                 and i.credit_note_of is null${invScope.sql}`,
              [id, access.clinicId, ...invScope.params]
            )
          : { rows: [{ due: 0 }] },
        () => caps.documents ? loadDocumentList(c, access.clinicId, { patientId: id }) : [],
        () => caps.documents
          ? c.query(
              `select id, name, name_ar, category, language from document_templates
               where clinic_id = $1 and is_active order by category, name`,
              [access.clinicId]
            )
          : none,
        // The clinic's tag vocabulary, so this file suggests the labels the
        // clinic already uses instead of inviting a third spelling of "سكري",
        // and so a tag wears the colour it was given in settings.
        () => c.query(`select name, color from clinic_tags where clinic_id = $1 order by sort, name`, [
          access.clinicId,
        ]),
        // Only companies still in use, so a list that has been tidied does not
        // offer a defunct insurer to the next patient — plus this patient's own,
        // so a file whose company was retired still says who covered them.
        // Not at all without Insurance: an empty list is what hides the card.
        () => caps.insurance
          ? c.query(
              `select id, name, coverage_percent, coverage_cap from insurers
                where clinic_id = $1 and (active or id = $2) order by name`,
              [access.clinicId, p.insurer_id ?? null]
            )
          : none,
        // The note categories this clinic defined. Inactive ones come too: a note
        // filed under a retired category still has to show which one.
        () => c.query(
          `select id, key, name, name_ar, color, is_system, active, sort
           from note_categories where clinic_id = $1 order by sort, name`,
          [access.clinicId]
        ),
        // The doctors a chart entry or a recorded treatment can be performed by.
        () => c.query(
          `select m.id, u.full_name as name from clinic_members m join users u on u.id = m.user_id
            where m.clinic_id = $1 and m.active and m.role = 'doctor' order by u.full_name`,
          [access.clinicId]
        ),
      ]);

    /*
      Without Insurance the file says nothing about cover, rather than only not
      drawing it: the row goes to the browser whole, so the fields are emptied
      here, and the card photos are left out of the files with them. Who covers
      a patient is billing, and the switch was turned off so that it stays with
      whoever does the billing.
    */
    const patient = caps.insurance
      ? p
      : { ...p, insurer_id: null, insurance_no: "", insurance_valid_until: null, cover_until: null };
    const visibleFiles = caps.insurance
      ? files.rows
      : files.rows.filter((f) => f.kind !== "insurance_card");

    return {
      patient,
      prescriptions,
      letters,
      notes: notes.rows,
      files: visibleFiles,
      appointments: appointments.rows,
      invoices: invoices.rows,
      conversation: conversation.rows[0] ?? null,
      defs: defs.rows,
      activity: activity.rows,
      balanceDue: Number(balance.rows[0].due),
      documents,
      templates: templates.rows,
      clinicTags: clinicTags.rows,
      insurers: insurers.rows,
      noteCategories: noteCategories.rows,
      dentalDoctors: dentalDoctors.rows as { id: string; name: string }[],
      // The saved chart: its entries and their history, the clinic's own treatments and favourites.
      dentalChart: dental ? await loadDentalChart(c, access.clinicId, id, { visits: caps.calendar, billing: caps.invoices }) : null,
      faceChart: face ? await loadFaceChart(c, access.clinicId, id, { billing: caps.invoices, stockCosts: can(access, "stock") }) : null,
      // The treatment record, for every clinic: what each visit was, and what was done at it that no chart draws.
      treatment: await loadTreatment(c, access.clinicId, id, { billing: caps.invoices, userId: access.session.user.id }),
      filesHub: await loadFilesHub(c, access.clinicId, id, p.full_name as string, (p.birth_date as Date | null) ?? null),
      // Who the patient comes with (0127): each member, how they are reached, and — for a member who may see it — what they owe.
      family: await loadFamily(c, access.clinicId, id, caps.invoices ? invoiceScopeSql(access, "i", 4) : null),
      // Notes written elsewhere in the file — visits, invoices, prescriptions… — for the Notes tab, each where its reader may look.
      noteFeed: await loadNoteFeed(
        c,
        access.clinicId,
        id,
        { visits: caps.calendar, invoices: caps.invoices, claims: caps.invoices && caps.insurance },
        invoiceScopeSql(access, "i", 6)
      ),
    };
  });

  if (!data) notFound();
  if ("mergedInto" in data && data.mergedInto) redirect(`/c/${slug}/patients/${data.mergedInto}`);
  const d = data as Exclude<typeof data, { mergedInto: string }>;

  return (
    <PatientProfile
      slug={slug}
      tz={access.clinic.timezone}
      today={DateTime.now().setZone(access.clinic.timezone).toISODate()!}
      currency={access.clinic.currency}
      balanceDue={d.balanceDue}
      family={d.family}
      patient={JSON.parse(JSON.stringify(d.patient))}
      notes={JSON.parse(JSON.stringify(d.notes))}
      noteFeed={d.noteFeed}
      files={JSON.parse(JSON.stringify(d.files))}
      appointments={JSON.parse(JSON.stringify(d.appointments))}
      invoices={JSON.parse(JSON.stringify(d.invoices))}
      conversation={d.conversation ? JSON.parse(JSON.stringify(d.conversation)) : null}
      defs={JSON.parse(JSON.stringify(d.defs))}
      activity={JSON.parse(JSON.stringify(d.activity))}
      documents={JSON.parse(JSON.stringify(d.documents))}
      docTemplates={JSON.parse(JSON.stringify(d.templates))}
      clinicTags={JSON.parse(JSON.stringify(d.clinicTags))}
      insurers={JSON.parse(JSON.stringify(d.insurers))}
      noteCategories={JSON.parse(JSON.stringify(d.noteCategories))}
      prescriptions={JSON.parse(JSON.stringify(d.prescriptions ?? []))}
      letters={JSON.parse(JSON.stringify(d.letters ?? []))}
      initialTab={tab}
      renderedAt={Date.now()}
      canSendDocuments={can(access, "documents.manage")}
      canSendDocLinks={access.clinic.features.esign_remote}
      caps={caps}
      country={countryFromClinic(access.clinic)}
      filesHub={d.filesHub ? JSON.parse(JSON.stringify({ ...d.filesHub, canMessage: can(access, "conversations") && !!d.patient.phone_e164, canManageDevices: can(access, "settings.clinic"), clinicName: access.clinic.name })) : null}
      treatment={JSON.parse(
        JSON.stringify({
          me: { id: access.session.user.id, name: access.session.user.fullName },
          myMemberId: access.memberId,
          doctors: d.dentalDoctors,
          canWrite: can(access, "patients.charts"),
          canBill: caps.invoices,
          currency: access.clinic.currency,
          treatment: d.treatment,
        })
      )}
      dental={
        d.dentalChart
          ? JSON.parse(
              JSON.stringify({
                me: { id: access.session.user.id, name: access.session.user.fullName },
                myMemberId: access.memberId,
                doctors: d.dentalDoctors,
                canWrite: can(access, "patients.charts"),
                canBook: caps.calendar,
                canBill: caps.invoices,
                canDeleteInvoices: can(access, "invoices.void"),
                canPrice: can(access, "settings.services"),
                currency: access.clinic.currency,
                chart: d.dentalChart,
                clinicName: access.clinic.name,
                // For the order sent to a lab: whose work it is, and how the lab's number is read.
                patientName: d.patient.full_name,
                country: countryFromClinic(access.clinic),
                // Pictures to the patient go through the inbox: its switch, and a number to send to.
                canMessage: can(access, "conversations") && !!d.patient.phone_e164,
              })
            )
          : null
      }
      face={
        d.faceChart
          ? JSON.parse(
              JSON.stringify({
                me: { id: access.session.user.id, name: access.session.user.fullName },
                myMemberId: access.memberId,
                doctors: d.dentalDoctors,
                canWrite: can(access, "patients.charts"),
                canBill: caps.invoices,
                canPrice: can(access, "settings.services"),
                // Sell a package: the doctor at the chair, or the desk.
                canSell: can(access, "patients.charts") || caps.invoices,
                // Products and stock, and what a treatment's product cost.
                canStock: can(access, "stock"),
                canDeleteInvoices: can(access, "invoices.void"),
                currency: access.clinic.currency,
                chart: d.faceChart,
              })
            )
          : null
      }
    />
  );
}

/**
 * What the patient's Files need besides the files: the clinic's machines, and
 * results a machine sent without saying whose that look like this patient's
 * — so they can be filed from here, without going to the Devices page. One
 * statement, one round trip; the likeness is scored in JS with the same rule
 * the Devices inbox uses (birth date counts 2, each shared name word 1).
 */
async function loadFilesHub(c: PoolClient, clinicId: string, patientId: string, fullName: string, birth: Date | null) {
  const r = (
    await c.query(
      `select
         (select coalesce(json_agg(json_build_object('id', d.id, 'name', d.name, 'kind', d.kind) order by d.created_at), '[]')
            from clinic_devices d where d.clinic_id = $2 and d.revoked_at is null) as devices,
         (select coalesce(json_agg(x order by x.received_at), '[]') from (
            select i.id, i.file_name, i.mime_type, i.kind, i.received_at, d.name as device, i.hint->'machine' as machine,
                   i.hint->>'folder' as folder, i.hint->>'originalName' as "originalName"
              from imaging_inbox i left join clinic_devices d on d.id = i.device_id
             where i.clinic_id = $2 and i.assigned_at is null and i.discarded_at is null
             order by i.received_at desc limit 200) x) as inbox,
         (select coalesce(json_agg(json_build_object('id', l.id, 'label', l.label, 'key', l.key) order by l.created_at), '[]')
            from imaging_patient_links l where l.clinic_id = $2 and l.patient_id = $1) as links,
         (select json_build_object('specialty', cl.specialty, 'specialties', cl.specialties) from clinics cl where cl.id = $2) as clinic`,
      [patientId, clinicId]
    )
  ).rows[0];
  const words = new Set(nameWords(fullName));
  const birthIso = birth ? `${birth.getFullYear()}-${String(birth.getMonth() + 1).padStart(2, "0")}-${String(birth.getDate()).padStart(2, "0")}` : null;
  type Inbox = {
    id: string;
    file_name: string;
    mime_type: string;
    kind: string;
    received_at: string;
    device: string | null;
    machine: { name?: string; birthDate?: string | null } | null;
    folder: string | null;
    originalName: string | null;
  };
  // What the machine called the patient — or, for a folder upload, the folder and file names.
  const likely = (r.inbox as Inbox[]).filter((i) => {
    const theirs = hintWords(i);
    const score = (birthIso && i.machine?.birthDate === birthIso ? 2 : 0) + theirs.filter((w) => words.has(w)).length;
    return score >= 2;
  });
  const practises = clinicSpecialties(r.clinic?.specialty, r.clinic?.specialties ?? []);
  return {
    devices: r.devices as { id: string; name: string; kind: string }[],
    likely,
    // What the clinic's machines call this patient, learned when somebody filed one of their pictures.
    links: r.links as { id: string; label: string; key: string }[],
    // The kinds of result this clinic's fields keep, in their order (lib/specialty-profile).
    kinds: profileFor(practises).files,
  };
}
