import { guardCap } from "@/lib/guard";
import { inClinic } from "@/lib/clinic-api";
import { loadBookingQuestions } from "@/lib/booking-intake";
import { BookingLinksClient } from "./booking-client";
import { can } from "@/lib/auth";

export default async function BookingSettingsPage({
  params,
}: {
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await params;
  const access = await guardCap(slug, "settings.booking");
  const data = await inClinic(access, async (c) => {
    const links = (
      await c.query(
        `select id, name, slug, doctor_member_ids, service_ids, section_id, min_notice_min, max_days_ahead,
                slot_granularity_min, approval_mode, active, headline, headline_ar, intro, intro_ar,
                success_note, success_note_ar, show_prices, allow_any_doctor,
                consent_text, consent_text_ar, require_consent, skip_service_step, require_otp,
                allow_multiple_services, brand_header
         from booking_links where clinic_id = $1 order by created_at`,
        [access.clinicId]
      )
    ).rows;
    const doctors = (
      await c.query(
        `select cm.id, u.full_name as name from clinic_members cm join users u on u.id = cm.user_id
         where cm.clinic_id = $1 and cm.role = 'doctor' and cm.active order by u.full_name`,
        [access.clinicId]
      )
    ).rows;
    const services = (
      await c.query(
        /*
          `bookable_online` comes along so the screen can say truthfully whether
          the single-service setting will do anything. The public page resolves
          a link to `active and bookable_online`, and a toggle that quietly does
          nothing because the one service it points at is not bookable online is
          worse than no toggle.
        */
        `select id, name, name_ar, bookable_online, section_id, duration_min,
                online_hours, online_from::text as online_from, online_until::text as online_until
           from services
          where clinic_id = $1 and active order by sort, name`,
        [access.clinicId]
      )
    ).rows;
    const sections = (
      await c.query(
        `select id, name, name_ar from service_sections
          where clinic_id = $1 order by sort, name`,
        [access.clinicId]
      )
    ).rows;
    // Switched-off questions are listed too — the screen has to show one in
    // order to switch it back on.
    const questions = await loadBookingQuestions(c, access.clinicId, { includeInactive: true });
    /*
      The patient fields a question may be mapped onto. Only `patient` scope:
      the context fields (clinic name, today's date) are resolved by the
      platform, and offering them here would promise a write that never happens.
    */
    const patientFields = (
      await c.query(
        `select key, label, label_ar, field_type, options from patient_field_definitions
         where clinic_id = $1 and scope = 'patient' and not hidden
           and key not in ('patient.full_name', 'patient.phone')
         order by display_order, label`,
        [access.clinicId]
      )
    ).rows;
    // What patients may do with their own visit from its link (0115).
    // The clinic's hours come along to start a service's online times from (0129).
    const changes = (
      await c.query(`select patient_changes, patient_changes_cutoff_hours, working_hours from clinics where id = $1`, [access.clinicId])
    ).rows[0];
    return { links, doctors, services, sections, questions, patientFields, changes };
  });

  return (
    <BookingLinksClient
      slug={slug}
      canEdit={can(access, "settings.booking")}
      links={JSON.parse(JSON.stringify(data.links))}
      doctors={JSON.parse(JSON.stringify(data.doctors))}
      services={JSON.parse(JSON.stringify(data.services))}
      sections={JSON.parse(JSON.stringify(data.sections))}
      questions={JSON.parse(JSON.stringify(data.questions))}
      patientFields={JSON.parse(JSON.stringify(data.patientFields))}
      clinicHours={data.changes?.working_hours ?? {}}
      patientChanges={{
        mode: data.changes?.patient_changes ?? "off",
        cutoffHours: Number(data.changes?.patient_changes_cutoff_hours ?? 12),
      }}
    />
  );
}
