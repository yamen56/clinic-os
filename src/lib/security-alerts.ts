import type { PoolClient } from "pg";
import { notifyUser } from "./notify";

/**
 * Telling a HIPAA-mode clinic's owners that something happened to its patient
 * records that they would want to know about now, not when they next read the
 * Activity log (0132).
 *
 * Each goes out as `security_alert`: urgent, through quiet hours, and not
 * something a person can switch off. Only clinics in HIPAA mode get these. For
 * everyone else the same events are in the audit log as they always were.
 *
 * Imported by the worker (bulk reads), so this stays inside src/lib.
 */
export type SecurityAlert =
  | { kind: "export_all"; who: string; count: number }
  | { kind: "support_visit"; who: string; reason: string }
  | { kind: "lockout"; who: string }
  | { kind: "bulk_reads"; who: string; count: number };

function words(a: SecurityAlert, ar: boolean): { title: string; body: string } {
  switch (a.kind) {
    case "export_all":
      return ar
        ? {
            title: `${a.who} صدّر قائمة المرضى كاملة`,
            body: `${a.count} مريض. إذا لم يكن هذا متوقعاً، راجع سجل النشاط وغيّر كلمة المرور.`,
          }
        : {
            title: `${a.who} exported the whole patient list`,
            body: `${a.count} ${a.count === 1 ? "patient" : "patients"}. If you didn't expect this, check the activity log and change the password.`,
          };
    case "support_visit":
      return ar
        ? { title: "دخل دعم كلينيكتي إلى العيادة", body: `${a.who}: ${a.reason}` }
        : { title: "Clinicti support opened the workspace", body: `${a.who}: ${a.reason}` };
    case "lockout":
      return ar
        ? {
            title: `قُفل حساب ${a.who} بعد كلمات مرور خاطئة`,
            body: "يُفتح وحده بعد 15 دقيقة. إذا لم يكن هو من يحاول، فقد يكون أحد يخمّن كلمة مروره.",
          }
        : {
            title: `${a.who}'s account was locked after wrong passwords`,
            body: "It opens again by itself in 15 minutes. If it wasn't them trying, someone may be guessing their password.",
          };
    case "bulk_reads":
      return ar
        ? {
            title: `${a.who} فتح ${a.count} ملف مريض خلال ساعة`,
            body: "هذا أكثر بكثير من المعتاد. راجع سجل النشاط إن لم يكن متوقعاً.",
          }
        : {
            title: `${a.who} opened ${a.count} patient files in an hour`,
            body: "That is far more than usual. Check the activity log if you didn't expect it.",
          };
  }
}

/**
 * Every active owner of the clinic, when it is in HIPAA mode; nobody otherwise.
 * `except` leaves out the person who did it, when they are an owner themselves.
 * Returns how many were told.
 */
export async function alertOwners(
  c: PoolClient,
  clinicId: string,
  alert: SecurityAlert,
  opts: { except?: string | null; dedupeKey?: string } = {}
): Promise<number> {
  const owners = await c.query<{ user_id: string; locale: string | null; slug: string }>(
    `select cm.user_id, u.locale, cl.slug
       from clinic_members cm
       join users u on u.id = cm.user_id
       join clinics cl on cl.id = cm.clinic_id
      where cm.clinic_id = $1 and cm.is_owner and cm.active
        and cl.hipaa_mode and cl.deleted_at is null
        and cm.user_id is distinct from $2`,
    [clinicId, opts.except ?? null]
  );
  for (const o of owners.rows) {
    const { title, body } = words(alert, o.locale !== "en");
    await notifyUser(c, o.user_id, {
      clinicId,
      kind: "security_alert",
      title: title.slice(0, 200),
      body: body.slice(0, 600),
      url: `/c/${o.slug}/settings/security`,
      dedupeKey: opts.dedupeKey,
    });
  }
  return owners.rowCount ?? 0;
}
