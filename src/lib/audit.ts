import type { PoolClient } from "pg";
import { requestMeta, trimUserAgent } from "./request-meta";

type AuditEntry = {
  clinicId?: string | null;
  userId?: string | null;
  impersonatedBy?: string | null;
  action: string;
  entity?: string;
  entityId?: string;
  detail?: Record<string, unknown>;
  /**
   * The patient this row is about, when it is about one. Usually left out:
   * it is read from `entityId` for a patient and from `detail.patientId` /
   * `detail.patient_id` for anything of theirs.
   */
  patientId?: string | null;
  /** Where it came from. Filled from the current request when left out. */
  ip?: string | null;
  userAgent?: string | null;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The patient a row is about, from wherever the caller put it. */
function patientOf(entry: AuditEntry): string | null {
  const raw =
    entry.patientId ??
    (entry.entity === "patient"
      ? entry.entityId
      : (entry.detail?.patientId ?? entry.detail?.patient_id));
  return typeof raw === "string" && UUID.test(raw) ? raw : null;
}

/**
 * The columns every row shares, in one order, so the two writers below cannot
 * drift apart. `audit_log` is append-only (migrations/0131): what goes in here
 * is what the clinic will be shown, for good.
 */
async function rowOf(entry: AuditEntry): Promise<unknown[]> {
  const meta = entry.ip !== undefined || entry.userAgent !== undefined ? null : await requestMeta();
  return [
    entry.clinicId ?? null,
    entry.userId ?? null,
    entry.impersonatedBy ?? null,
    entry.action,
    entry.entity ?? "",
    entry.entityId ?? "",
    JSON.stringify(entry.detail ?? {}),
    patientOf(entry),
    entry.ip ?? meta?.ip ?? null,
    trimUserAgent(entry.userAgent ?? meta?.userAgent ?? null),
  ];
}

export async function audit(c: PoolClient, entry: AuditEntry) {
  await c.query(
    `insert into audit_log (clinic_id, user_id, impersonated_by, action, entity, entity_id, detail,
                            patient_id, ip, user_agent)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    await rowOf(entry)
  );
}

/**
 * Somebody looked at a patient's record.
 *
 * Writes used to be the only thing recorded, so "who opened this file" had no
 * answer — and it is the first question a health-data review asks, and the one
 * a patient asks after a leak. At most one row per person, file and action an
 * hour: a receptionist refreshing a file all morning is one fact, not three
 * hundred, and a log nobody can read for the noise answers nothing either.
 *
 * One statement, so the page that calls it pays one round trip, not two.
 */
export async function auditView(c: PoolClient, entry: AuditEntry) {
  await c.query(
    `insert into audit_log (clinic_id, user_id, impersonated_by, action, entity, entity_id, detail,
                            patient_id, ip, user_agent)
     select $1, $2::uuid, $3, $4, $5, $6, $7, $8, $9, $10
      where not exists (
        select 1 from audit_log
         where entity_id = $6 and action = $4 and user_id is not distinct from $2::uuid
           and created_at > now() - interval '1 hour')`,
    await rowOf(entry)
  );
}
