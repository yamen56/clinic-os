import type { PoolClient } from "pg";
import { DateTime } from "luxon";
import type { ClinicAccess } from "../auth";
import type { Dict } from "../i18n/en";
import type { ExportColumn, ExportSheet, ExportTable } from "../exports/table";
import { MAX_SHEET_ROWS } from "../exports/payments";
import { failureReason } from "../wa-delivery";
import { unbilledWork } from "../charts/dental/billing-server";
import type { ReportAccess } from "./access";
import { bounds, type Period } from "./period";
import { treatmentsReport } from "./treatments";
import { teamReport } from "./team";

/**
 * Each report's rows, as a download (Excel, CSV or PDF — lib/exports).
 *
 * The figures on screen are counts; the download is the list behind them, so
 * a clinic can work it: ring the patients with nothing booked, check the
 * missed visits. Two rules keep a report from becoming a second door to the
 * patient list, which is guarded on purpose (`patients.export`, with a fresh
 * password):
 *
 *   - no phone numbers, ever;
 *   - patient names only for a member who holds `patients.export`; anybody
 *     else gets the file number, which the clinic can look up one at a time.
 *
 * The first sheet is the main list, because a CSV writes only the first.
 */

export type ReportExportArea = "appointments" | "patients" | "treatments" | "team" | "messages" | "mine";
export const REPORT_EXPORT_AREAS: ReportExportArea[] = ["appointments", "patients", "treatments", "team", "messages", "mine"];

type Built = { table: ExportTable; over: number | null };

export async function reportTable(
  c: PoolClient,
  access: ClinicAccess,
  ra: ReportAccess,
  area: ReportExportArea,
  period: Period,
  t: Dict,
  locale: "ar" | "en"
): Promise<Built> {
  const tz = access.clinic.timezone;
  const intl = locale === "ar" ? "ar-JO-u-nu-latn" : "en-GB";
  const X = t.reports.exports;
  const b = bounds(period);
  const day = (d: Date | string) => DateTime.fromJSDate(new Date(d)).setZone(tz).toFormat("yyyy-MM-dd");
  const time = (d: Date | string) => DateTime.fromJSDate(new Date(d)).setZone(tz).toFormat("HH:mm");
  const last = period.to.minus({ days: 1 });
  const subtitle = `${period.from.setLocale(intl).toFormat("d LLL yyyy")} – ${last.setLocale(intl).toFormat("d LLL yyyy")}`;
  const names = ra.exportNames;
  const who: ExportColumn = names ? { key: "patient", label: t.exports.patient } : { key: "file_no", label: X.fileNo };
  const whoOf = (r: Record<string, unknown>) => (names ? String(r.full_name ?? "") : String(r.file_no ?? ""));
  const pick = (en: unknown, ar: unknown) => String((locale === "ar" ? ar || en : en || ar) ?? "");
  const table = (title: string, sheets: ExportSheet[]): ExportTable => ({
    title,
    subtitle,
    clinicName: (locale === "ar" && access.clinic.nameAr) || access.clinic.name,
    fileName: `${area}-${access.clinic.slug}-${DateTime.now().setZone(tz).toISODate()}`,
    locale,
    currency: access.clinic.currency,
    sheets,
  });
  const over = async (sql: string, params: unknown[]) =>
    Number((await c.query(`select count(*)::int as n from (${sql}) x`, params)).rows[0].n);

  if (area === "appointments" || area === "mine") {
    const doc = area === "mine" ? ra.me : null;
    const SQL = `select a.starts_at, a.status, case when a.walk_in then 'walk_in' else coalesce(a.source, 'staff') end as source,
                        a.cancelled_by, a.cancel_reason, p.full_name, p.file_no, u.full_name as doctor,
                        s.name as service, s.name_ar as service_ar
                   from appointments a
                   join patients p on p.id = a.patient_id
                   left join clinic_members cm on cm.id = a.doctor_member_id
                   left join users u on u.id = cm.user_id
                   left join services s on s.id = a.service_id
                  where a.clinic_id = $1 and a.starts_at >= $2 and a.starts_at < $3 and ($4::uuid is null or a.doctor_member_id = $4)`;
    const params = [access.clinicId, b.from, b.to, doc];
    const rows = (await c.query(`${SQL} order by a.starts_at limit ${MAX_SHEET_ROWS + 1}`, params)).rows;
    if (rows.length > MAX_SHEET_ROWS) return { table: table("", []), over: await over(SQL, params) };
    const A = t.reports.appointments;
    return {
      over: null,
      table: table(area === "mine" ? X.mine : X.appointments, [
        {
          name: area === "mine" ? X.mine : X.appointments,
          columns: [
            { key: "date", label: t.exports.date, kind: "date" },
            { key: "time", label: X.time },
            who,
            ...(area === "mine" ? [] : [{ key: "doctor", label: X.doctor }]),
            { key: "service", label: X.service },
            { key: "status", label: X.status },
            { key: "source", label: X.source },
            { key: "cancelled_by", label: X.cancelledBy },
            { key: "reason", label: X.reason },
          ],
          rows: rows.map((r) => ({
            date: day(r.starts_at),
            time: time(r.starts_at),
            patient: names ? r.full_name : null,
            file_no: names ? null : r.file_no,
            doctor: r.doctor ?? "",
            service: pick(r.service, r.service_ar),
            status: (X.statuses as Record<string, string>)[r.status] ?? r.status,
            source: (A.sourceNames as Record<string, string>)[r.source] ?? r.source,
            cancelled_by: r.status === "cancelled" ? ((A.cancelNames as Record<string, string>)[r.cancelled_by ?? ""] ?? "") : "",
            reason: r.status === "cancelled" ? (r.cancel_reason ?? "") : "",
          })),
        },
      ]),
    };
  }

  if (area === "patients") {
    const SQL = `select p.created_at, p.full_name, p.file_no, p.gender, p.birth_date, p.referral_source
                   from patients p
                  where p.clinic_id = $1 and p.merged_into is null and p.created_at >= $2 and p.created_at < $3`;
    const params = [access.clinicId, b.from, b.to];
    const rows = (await c.query(`${SQL} order by p.created_at limit ${MAX_SHEET_ROWS + 1}`, params)).rows;
    if (rows.length > MAX_SHEET_ROWS) return { table: table("", []), over: await over(SQL, params) };
    const P = t.reports.patients;
    return {
      over: null,
      table: table(X.patients, [
        {
          name: X.patients,
          columns: [
            { key: "created", label: X.createdAt, kind: "date" },
            ...(names ? [{ key: "patient", label: t.exports.patient }] : []),
            { key: "file_no", label: X.fileNo },
            { key: "gender", label: X.gender },
            { key: "age", label: X.age, kind: "number" as const },
            { key: "referral", label: X.referral },
          ],
          rows: rows.map((r) => ({
            created: day(r.created_at),
            patient: names ? r.full_name : null,
            file_no: r.file_no ?? "",
            gender: (P.genders as Record<string, string>)[r.gender ?? "unknown"] ?? "",
            age: r.birth_date ? Math.floor(DateTime.now().diff(DateTime.fromJSDate(new Date(r.birth_date)), "years").years) : null,
            referral: r.referral_source ? ((t.referral.sources as Record<string, string>)[r.referral_source] ?? r.referral_source) : "",
          })),
        },
      ]),
    };
  }

  if (area === "treatments") {
    const x = await treatmentsReport(c, {
      clinicId: access.clinicId,
      tz,
      period,
      dental: ra.modules.dental,
      documents: ra.modules.documents,
    });
    const fileNos = new Map<string, string>();
    if (!names) {
      const ids = [...new Set([...x.notBooked.map((v) => v.patientId), ...x.unbilled.rows.map((v) => v.patientId)])];
      if (ids.length) {
        for (const r of (await c.query(`select id, file_no from patients where id = any($1::uuid[])`, [ids])).rows) {
          fileNos.set(String(r.id), String(r.file_no ?? ""));
        }
      }
    }
    const person = (id: string, name: string): Record<string, string | null> =>
      names ? { patient: name, file_no: null } : { patient: null, file_no: fileNos.get(id) ?? "" };
    const value = ra.money ? [{ key: "value", label: X.value, kind: "money" as const }] : [];
    return {
      over: null,
      table: table(X.treatments, [
        {
          name: X.planned,
          columns: [who, { key: "treatment", label: X.treatment }, { key: "planned", label: X.plannedOn, kind: "date" }, ...value],
          rows: x.notBooked.map((v) => ({
            ...person(v.patientId, v.name),
            treatment: pick(v.label, v.labelAr),
            planned: day(v.plannedAt),
            ...(ra.money ? { value: v.value } : {}),
          })),
        },
        {
          name: X.unbilled,
          columns: [who, { key: "count", label: X.count, kind: "number" }, { key: "last", label: X.lastDone, kind: "date" }, ...value],
          rows: (await unbilledWork(c, access.clinicId, null, MAX_SHEET_ROWS)).rows.map((v) => ({
            ...person(v.patientId, v.name),
            count: v.count,
            last: day(v.lastAt),
            ...(ra.money ? { value: v.value } : {}),
          })),
        },
        {
          name: X.treatments,
          columns: [{ key: "treatment", label: X.treatment }, { key: "count", label: X.count, kind: "number" }, ...value],
          rows: x.top.map((v) => ({ treatment: pick(v.label, v.labelAr), count: v.n, ...(ra.money ? { value: v.value } : {}) })),
        },
      ]),
    };
  }

  if (area === "team") {
    const x = await teamReport(c, { clinicId: access.clinicId, tz, period, money: ra.money });
    return {
      over: null,
      table: table(X.team, [
        {
          name: X.team,
          columns: [
            { key: "doctor", label: X.doctor },
            { key: "booked", label: X.booked, kind: "number" },
            { key: "attended", label: X.attended, kind: "number" },
            { key: "missed", label: X.missed, kind: "number" },
            { key: "patients", label: X.patientsSeen, kind: "number" },
            { key: "new", label: X.newPatients, kind: "number" },
            { key: "room", label: X.roomMin, kind: "number" },
            { key: "fill", label: X.fillPct, kind: "number" },
            { key: "treatments", label: X.treatmentsDone, kind: "number" },
            ...(ra.money ? [{ key: "produced", label: X.produced, kind: "money" as const }] : []),
          ],
          rows: x.doctors.map((d) => ({
            doctor: d.name,
            booked: d.booked,
            attended: d.attended,
            missed: d.noShows,
            patients: d.patients,
            new: d.newPatients,
            room: d.roomMin === null ? null : Math.round(d.roomMin),
            fill: d.fill,
            treatments: d.treatments,
            ...(ra.money ? { produced: d.produced ?? 0 } : {}),
          })),
        },
      ]),
    };
  }

  /* messages: what failed, when, and why — never the number it went to. */
  const SQL = `select m.created_at, m.error, m.sender_kind, p.full_name, p.file_no
                 from messages m
                 join conversations cv on cv.id = m.conversation_id
                 left join patients p on p.id = cv.patient_id
                where m.clinic_id = $1 and m.direction = 'out' and m.status = 'failed' and m.created_at >= $2 and m.created_at < $3`;
  const params = [access.clinicId, b.from, b.to];
  const rows = (await c.query(`${SQL} order by m.created_at limit ${MAX_SHEET_ROWS + 1}`, params)).rows;
  if (rows.length > MAX_SHEET_ROWS) return { table: table("", []), over: await over(SQL, params) };
  const M = t.reports.messages;
  return {
    over: null,
    table: table(X.messages, [
      {
        name: X.messages,
        columns: [
          { key: "date", label: t.exports.date, kind: "date" },
          { key: "time", label: X.time },
          who,
          { key: "sent_by", label: X.sentBy },
          { key: "reason", label: X.reason },
        ],
        rows: rows.map((r) => ({
          date: day(r.created_at),
          time: time(r.created_at),
          patient: names ? (r.full_name ?? "") : null,
          file_no: names ? null : (r.file_no ?? ""),
          sent_by: (M.kindNames as Record<string, string>)[r.sender_kind] ?? r.sender_kind,
          reason: (t.reports.failReasons as Record<string, string>)[failureReason(r.error).reason] ?? "",
        })),
      },
    ]),
  };
}
