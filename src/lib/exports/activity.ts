import type { PoolClient } from "pg";
import { DateTime } from "luxon";
import type { ClinicAccess } from "@/lib/auth";
import type { Dict } from "@/lib/i18n/en";
import { labelOf, loadActivity, type ActivityFilters } from "@/lib/activity-log";
import type { ExportTable } from "./table";

/** Rows an activity export carries before it asks for a narrower filter. */
export const MAX_ACTIVITY_ROWS = 20_000;

/**
 * The Activity log, filtered as it is on screen, as an export: for an owner
 * answering a patient's "who opened my file", or a regulator's question.
 */
export async function activityTable(
  c: PoolClient,
  access: ClinicAccess,
  filters: ActivityFilters,
  t: Dict,
  locale: "ar" | "en"
): Promise<{ table: ExportTable; over: boolean }> {
  const { rows, more } = await loadActivity(
    c,
    { id: access.clinicId, timezone: access.clinic.timezone },
    filters,
    { limit: MAX_ACTIVITY_ROWS }
  );
  const L = t.activityLog;
  const actions = L.actions as Record<string, string>;
  const patientPhrases = t.patients.overview.activity as Record<string, string>;
  const tz = access.clinic.timezone;
  const intl = locale === "ar" ? "ar-JO-u-nu-latn" : "en-GB";
  return {
    over: more,
    table: {
      title: L.title,
      subtitle:
        filters.from || filters.to ? [filters.from, filters.to].filter(Boolean).join(" – ") : undefined,
      clinicName: (locale === "ar" && access.clinic.nameAr) || access.clinic.name,
      fileName: `activity-${access.clinic.slug}-${DateTime.now().setZone(tz).toISODate()}`,
      locale,
      currency: access.clinic.currency,
      sheets: [
        {
          name: L.title.slice(0, 31),
          columns: [
            { key: "at", label: L.colWhen, kind: "date" },
            { key: "who", label: L.colWho },
            { key: "what", label: L.colWhat },
            { key: "group", label: L.group },
            { key: "patient", label: L.colPatient },
            { key: "note", label: L.colNote },
            { key: "ip", label: L.colIp },
            { key: "device", label: L.colDevice },
          ],
          rows: rows.map((r) => {
            const l = labelOf(r.action, r.group, actions);
            return {
              at: DateTime.fromISO(r.at, { zone: tz }).setLocale(intl).toFormat("yyyy-MM-dd HH:mm:ss"),
              who: r.bySupport ? `${L.support}${r.actor ? ` (${r.actor})` : ""}` : (r.actor ?? L.someone),
              what: l.kind === "action" ? actions[l.key] : l.kind === "patient" ? patientPhrases[l.key] : L.fallback[l.key],
              group: L.groups[r.group],
              patient: r.patientId ? (r.patientName ?? L.removedPatient) : "",
              note: r.note ?? "",
              ip: r.ip ?? "",
              device: r.device ?? "",
            };
          }),
        },
      ],
    },
  };
}
