import type { PoolClient } from "pg";
import { DateTime } from "luxon";
import { activityKey, type ActivityKey } from "./patient-activity";

/**
 * The clinic's Activity log: the audit log, as an owner reads it (HIPAA work,
 * Phase 6).
 *
 * Who signed in, whose file was opened, what changed, what money moved, what
 * left the building, and what Clinicti support did while it was in. The
 * audit log has kept all of it since migration 0131 made it append-only; this
 * is the screen that answers "who looked at this patient's file" without a
 * database.
 *
 * Every row is put in one of seven groups by its action code. The same rules
 * run in Postgres (to filter and page) and here (to label), so a group
 * filter and the group a row shows under can never disagree.
 */

export type ActivityGroup = "signin" | "opened" | "records" | "money" | "exports" | "team" | "support";
export const ACTIVITY_GROUPS: ActivityGroup[] = ["signin", "opened", "records", "money", "exports", "team", "support"];

/** In order: the first group whose pattern matches wins. Anything unmatched is "team". */
const RULES: [ActivityGroup, string[]][] = [
  ["signin", ["auth.%"]],
  ["opened", ["%.view", "patient.file.dicom"]],
  [
    "exports",
    ["%.export", "%.export_all", "%.send", "patient.file.whatsapp", "appointment.send_visit_link"],
  ],
  [
    "money",
    [
      "invoice.%",
      "payment.%",
      "payout.%",
      "bill.%",
      "expense%",
      "claim.%",
      "receipt.%",
      "lab_case.paid",
      "chart.mark.no_charge",
      "chart.mark.charge_restored",
      "dental.mark.fee",
      "face.package.sell",
    ],
  ],
  [
    "records",
    [
      "patient.%",
      "patients.%",
      "appointment.%",
      "dental.%",
      "face.%",
      "treatment.%",
      "chart.%",
      "lab_case.%",
      "imaging.%",
      "document.%",
      "letter.%",
      "prescription.%",
      "waitlist.%",
      "task.%",
    ],
  ],
];

/** A LIKE pattern with `_` taken literally (it is a wildcard in LIKE, and our codes are full of it). */
const like = (p: string) => p.replace(/_/g, "\\_");
const asRegex = (p: string) => new RegExp(`^${p.replace(/[.]/g, "\\.").replace(/%/g, ".*")}$`);
const MATCHERS = RULES.map(([g, pats]) => [g, pats.map(asRegex)] as const);

/** Support first: anything done during a support visit, or by the agency, is the agency's. */
export function groupOf(action: string, bySupport: boolean): ActivityGroup {
  if (bySupport || action.startsWith("admin.")) return "support";
  for (const [g, res] of MATCHERS) if (res.some((r) => r.test(action))) return g;
  return "team";
}

/** The same decision in SQL, for the row alias `a`. Built from constants only. */
export function groupSql(a = "a"): string {
  const whens = RULES.map(
    ([g, pats]) => `when ${pats.map((p) => `${a}.action like '${like(p)}'`).join(" or ")} then '${g}'`
  ).join(" ");
  return `(case when ${a}.impersonated_by is not null or ${a}.action like 'admin.%' then 'support' ${whens} else 'team' end)`;
}

/**
 * The phrase a row is shown with: its own, when the dictionary has one; the
 * patient card's, for a change to a patient's record; otherwise its group's.
 * A raw action code never reaches the screen.
 */
export type ActivityLabel =
  | { kind: "action"; key: string }
  | { kind: "patient"; key: ActivityKey }
  | { kind: "group"; key: ActivityGroup };

export function labelOf(action: string, group: ActivityGroup, known: Record<string, string>): ActivityLabel {
  if (known[action]) return { kind: "action", key: action };
  if (group === "records" || group === "opened") {
    const k = activityKey(action);
    if (k !== "other") return { kind: "patient", key: k };
  }
  return { kind: "group", key: group };
}

/** "Chrome on Windows", from a user-agent string. Good enough to tell a phone from the front desk. */
export function deviceOf(ua: string | null): string | null {
  if (!ua) return null;
  const browser = /Edg\//.test(ua)
    ? "Edge"
    : /SamsungBrowser/.test(ua)
      ? "Samsung Internet"
      : /Firefox\//.test(ua)
        ? "Firefox"
        : /Chrome\//.test(ua) || /CriOS/.test(ua)
          ? "Chrome"
          : /Safari\//.test(ua)
            ? "Safari"
            : null;
  const os = /iPhone/.test(ua)
    ? "iPhone"
    : /iPad/.test(ua)
      ? "iPad"
      : /Android/.test(ua)
        ? "Android"
        : /Windows/.test(ua)
          ? "Windows"
          : /Mac OS X|Macintosh/.test(ua)
            ? "Mac"
            : /Linux/.test(ua)
              ? "Linux"
              : null;
  if (browser && os) return `${browser} · ${os}`;
  return browser ?? os;
}

export type ActivityFilters = {
  /** A member's user id. */
  person: string | null;
  patient: string | null;
  group: ActivityGroup | null;
  /** Clinic-local calendar days, inclusive: "2026-12-01". */
  from: string | null;
  to: string | null;
};

export function parseFilters(sp: Record<string, string | string[] | undefined>): ActivityFilters {
  const one = (k: string) => {
    const v = sp[k];
    return typeof v === "string" && v ? v : null;
  };
  const uuid = (v: string | null) => (v && /^[0-9a-f-]{36}$/i.test(v) ? v : null);
  const day = (v: string | null) => (v && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null);
  const g = one("group");
  return {
    person: uuid(one("person")),
    patient: uuid(one("patient")),
    group: g && (ACTIVITY_GROUPS as string[]).includes(g) ? (g as ActivityGroup) : null,
    from: day(one("from")),
    to: day(one("to")),
  };
}

export type ActivityRow = {
  id: string;
  at: string;
  /** Where the next page starts: this row's exact time (to the microsecond) and id. */
  cursor: string;
  action: string;
  group: ActivityGroup;
  userId: string | null;
  /** Who did it: during a support visit, the agent, not the person whose session they were in. */
  actor: string | null;
  bySupport: boolean;
  patientId: string | null;
  patientName: string | null;
  ip: string | null;
  device: string | null;
  /** A little of the row's detail worth reading: a support visit's reason, an export's count, a file's name. */
  note: string | null;
  /** A deleted file still in the bin (0134): its id, for Restore. */
  restorableFileId: string | null;
};

/**
 * A page's end, to carry on from: the last row's time and id.
 *
 * The time is Postgres's own, to the microsecond. A JavaScript Date keeps only
 * milliseconds, and every row one transaction writes shares its time, so a
 * cursor rounded to the millisecond would skip the rest of such a batch.
 */
export type ActivityCursor = { at: string; id: string };

export function cursorOf(raw: string | undefined | null): ActivityCursor | null {
  if (!raw) return null;
  const [at, id] = raw.split("~");
  if (!at || !id || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(at) || !/^[0-9a-f-]{36}$/i.test(id)) return null;
  return { at, id };
}

export const PAGE_SIZE = 100;

/**
 * One page of the log, newest first, `limit` rows and whether there is more.
 *
 * Two halves, merged: the clinic's own rows, and the sign-in rows that belong
 * to no clinic (written against the account, lib/auth-throttle) for the
 * people who are members here. Read with the system role: the caller has
 * already checked `settings.audit`, and both halves name the clinic or its
 * members explicitly.
 */
export async function loadActivity(
  c: PoolClient,
  clinic: { id: string; timezone: string },
  f: ActivityFilters,
  opts: { before?: ActivityCursor | null; limit?: number } = {}
): Promise<{ rows: ActivityRow[]; more: boolean }> {
  const limit = opts.limit ?? PAGE_SIZE;
  const vals: unknown[] = [clinic.id];
  const conds: string[] = [];
  const add = (sql: (n: string) => string, v: unknown) => {
    vals.push(v);
    conds.push(sql(`$${vals.length}`));
  };
  if (f.person) add((n) => `a.user_id = ${n}`, f.person);
  if (f.patient) add((n) => `a.patient_id = ${n}`, f.patient);
  if (f.group) add((n) => `${groupSql("a")} = ${n}`, f.group);
  const tz = clinic.timezone || "Asia/Amman";
  if (f.from) add((n) => `a.created_at >= ${n}`, DateTime.fromISO(f.from, { zone: tz }).startOf("day").toUTC().toISO());
  if (f.to) add((n) => `a.created_at < ${n}`, DateTime.fromISO(f.to, { zone: tz }).plus({ days: 1 }).startOf("day").toUTC().toISO());
  if (opts.before) {
    vals.push(opts.before.at, opts.before.id);
    conds.push(`(a.created_at, a.id) < ($${vals.length - 1}::timestamptz, $${vals.length}::uuid)`);
  }
  const extra = conds.length ? `and ${conds.join(" and ")}` : "";
  const cols = `a.id, a.created_at, a.action, a.user_id, a.impersonated_by, a.ip, a.user_agent, a.patient_id, a.detail, a.entity_id`;
  // A patient filter can only match the clinic's own rows: sign-ins name no patient.
  const signIns = f.patient
    ? ""
    : `union all
       (select ${cols} from audit_log a
         where a.clinic_id is null and a.action like 'auth.%'
           and a.user_id in (select m.user_id from clinic_members m where m.clinic_id = $1)
           ${extra}
         order by a.created_at desc, a.id desc limit ${limit + 1})`;
  const r = await c.query(
    `select x.*, ${groupSql("x")} as grp,
            to_char(x.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as cursor_at, coalesce(ib.full_name, u.full_name) as actor, p.full_name as patient_name,
            fb.file_id as bin_file_id
       from (
         (select ${cols} from audit_log a
           where a.clinic_id = $1 ${extra}
           order by a.created_at desc, a.id desc limit ${limit + 1})
         ${signIns}
       ) x
       left join users u on u.id = x.user_id
       left join users ib on ib.id = x.impersonated_by
       left join patient_files_bin fb
         on x.action = 'patient.file.delete' and fb.clinic_id = $1 and fb.file_id::text = x.entity_id
       left join patients p on p.id = x.patient_id and p.clinic_id = $1
      order by x.created_at desc, x.id desc
      limit ${limit + 1}`,
    vals
  );
  const rows: ActivityRow[] = r.rows.slice(0, limit).map((row) => {
    const d = (row.detail ?? {}) as Record<string, unknown>;
    const note =
      typeof d.reason === "string" && d.reason
        ? d.reason
        : typeof d.count === "number"
          ? String(d.count)
          : typeof d.name === "string" && d.name
            ? d.name
            : null;
    return {
      id: row.id,
      at: new Date(row.created_at).toISOString(),
      cursor: `${row.cursor_at}~${row.id}`,
      action: row.action,
      group: row.grp as ActivityGroup,
      userId: row.user_id,
      actor: row.actor,
      bySupport: !!row.impersonated_by || String(row.action).startsWith("admin."),
      patientId: row.patient_id,
      patientName: row.patient_name,
      ip: row.ip,
      device: deviceOf(row.user_agent),
      note,
      restorableFileId: row.bin_file_id ?? null,
    };
  });
  return { rows, more: r.rows.length > limit };
}

/** Everyone who can appear in the log's person filter: the clinic's members, past and present. */
export async function activityPeople(c: PoolClient, clinicId: string): Promise<{ id: string; name: string }[]> {
  return (
    await c.query<{ id: string; name: string }>(
      `select u.id, u.full_name as name
         from clinic_members m join users u on u.id = m.user_id
        where m.clinic_id = $1
        order by m.active desc, u.full_name`,
      [clinicId]
    )
  ).rows;
}
