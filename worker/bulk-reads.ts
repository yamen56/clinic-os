import { withSystem } from "./db";
import { alertOwners } from "../src/lib/security-alerts";

/** More distinct patients than this opened by one person in an hour is worth an owner's look. */
export const BULK_READ_LIMIT = 100;
/** The reads that count: opening a patient, or anything of theirs. */
const PATIENT_READS = [
  "patient.view",
  "patient.file.view",
  "patient.file.dicom",
  "patient.note.audio.view",
  "letter.view",
  "prescription.view",
  "treatment.record",
];
let lastBulkWatch = 0;

/**
 * One person opening the files of more than a hundred patients within an
 * hour, in a HIPAA-mode clinic (0132). A doctor sees thirty in a busy day; a
 * hundred in an hour is someone copying records out, or a stolen login doing
 * it for them. The owners are told once a day per person, however long it
 * goes on, and the Activity log has the detail.
 *
 * Every ten minutes by the clock it keeps itself: the tick drifts, so a
 * minute-of-the-hour test could miss it for hours.
 */
export async function bulkReadWatch(opts: { force?: boolean } = {}) {
  if (!opts.force && Date.now() - lastBulkWatch < 10 * 60_000) return;
  lastBulkWatch = Date.now();
  await withSystem(async (c) => {
    const heavy = await c.query<{ clinic_id: string; user_id: string; full_name: string; n: number }>(
      `select a.clinic_id, a.user_id, u.full_name, count(distinct a.patient_id)::int as n
         from clinics cl
         join audit_log a on a.clinic_id = cl.id and a.created_at > now() - interval '1 hour'
         join users u on u.id = a.user_id
        where cl.hipaa_mode and cl.deleted_at is null
          and a.patient_id is not null
          and a.action = any($1::text[])
        group by a.clinic_id, a.user_id, u.full_name
       having count(distinct a.patient_id) > $2`,
      [PATIENT_READS, BULK_READ_LIMIT]
    );
    const day = new Date().toISOString().slice(0, 10);
    for (const r of heavy.rows) {
      await alertOwners(
        c,
        r.clinic_id,
        { kind: "bulk_reads", who: r.full_name, count: r.n },
        { dedupeKey: `bulk_reads:${r.clinic_id}:${r.user_id}:${day}` }
      );
    }
  });
}
