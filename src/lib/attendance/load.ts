import type { PoolClient } from "pg";
import { DateTime } from "luxon";
import { cellFor, loadRotaPeople, type RotaContext, type RotaPerson } from "../rota";
import { resolveCapabilities, type MemberRole } from "../permissions";
import { parseAttendance, mustClock, type AttendanceSettings, type ClockMode } from "./settings";
import { applyFixes, summariseDay, type Activity, type DaySummary, type RawFix, type RawPunch } from "./day";

/*
  Reading attendance (HR step 2, 2026-12-05). Server-side and worker-safe:
  only src/lib, no Next.
*/

export async function loadAttendanceSettings(c: PoolClient, clinicId: string): Promise<AttendanceSettings> {
  const r = await c.query(`select attendance from clinics where id = $1`, [clinicId]);
  return parseAttendance(r.rows[0]?.attendance);
}

export type AttPerson = RotaPerson & {
  clockMode: ClockMode;
  mustClock: boolean;
  noticeAt: string | null;
  /** The deal that decided `auto`, for the settings screen. */
  deal: "percentage" | "on_call" | "salary" | "none";
};

export async function loadAttendancePeople(c: PoolClient, clinicId: string, memberId?: string): Promise<AttPerson[]> {
  const people = await loadRotaPeople(c, clinicId, memberId);
  if (!people.length) return [];
  const extra = (
    await c.query(
      `select id, clock_mode, commission_percent, on_call_fee, salary_amount, attendance_notice_at
         from clinic_members where clinic_id = $1 and id = any($2::uuid[])`,
      [clinicId, people.map((p) => p.id)]
    )
  ).rows as {
    id: string;
    clock_mode: ClockMode;
    commission_percent: unknown;
    on_call_fee: unknown;
    salary_amount: unknown;
    attendance_notice_at: Date | null;
  }[];
  const byId = new Map(extra.map((e) => [e.id, e]));
  return people.map((p) => {
    const e = byId.get(p.id)!;
    return {
      ...p,
      clockMode: e.clock_mode,
      mustClock: mustClock(e),
      noticeAt: e.attendance_notice_at ? new Date(e.attendance_notice_at).toISOString() : null,
      deal: e.commission_percent != null ? "percentage" : e.on_call_fee != null ? "on_call" : e.salary_amount != null ? "salary" : "none",
    };
  });
}

/** `from`..`to` are clinic dates, inclusive. */
const BETWEEN = (col: string) =>
  `${col} >= ($2::date)::timestamp at time zone $4 and ${col} < ($3::date + 1)::timestamp at time zone $4`;

export async function loadPunches(
  c: PoolClient,
  clinicId: string,
  from: string,
  to: string,
  tz: string,
  memberId?: string | null
): Promise<RawPunch[]> {
  return (
    await c.query(
      `select p.id, p.member_id, p.kind, p.at, p.way, p.confidence, p.reasons, p.evidence,
              exists (select 1 from attendance_photos ph where ph.punch_id = p.id and ph.purged_at is null) as photo
         from attendance_punches p
        where p.clinic_id = $1 and ${BETWEEN("p.at")} and ($5::uuid is null or p.member_id = $5)
        order by p.at`,
      [clinicId, from, to, tz, memberId ?? null]
    )
  ).rows as RawPunch[];
}

export type FixRow = RawFix & {
  asked_by: string | null;
  asked_by_name: string | null;
  asked_at: Date;
  decided_by_name: string | null;
  decided_at: Date | null;
  decision_note: string;
  /** When the punch it is about happened, or the time it adds. */
  day_at: Date;
};

/** Fixes about punches in the range, or adding one in it, decided or not. */
export async function loadFixes(
  c: PoolClient,
  clinicId: string,
  from: string,
  to: string,
  tz: string,
  memberId?: string | null
): Promise<FixRow[]> {
  return (
    await c.query(
      `select f.id, f.member_id, f.kind, f.punch_kind, f.at, f.punch_id, f.reason, f.status,
              f.asked_by, ua.full_name as asked_by_name, f.asked_at,
              ud.full_name as decided_by_name, f.decided_at, f.decision_note,
              coalesce(f.at, p.at) as day_at
         from attendance_fixes f
         left join attendance_punches p on p.id = f.punch_id
         left join users ua on ua.id = f.asked_by
         left join users ud on ud.id = f.decided_by
        where f.clinic_id = $1 and ${BETWEEN("coalesce(f.at, p.at)")} and ($5::uuid is null or f.member_id = $5)
        order by f.asked_at`,
      [clinicId, from, to, tz, memberId ?? null]
    )
  ).rows as FixRow[];
}

/**
 * When each person was using the app, per clinic date: their first and last
 * recorded action and how many. The work check — "forgot to clock in, but
 * finished twelve visits" — reads this. Support visits are not the person.
 */
export async function loadActivity(
  c: PoolClient,
  clinicId: string,
  userIds: string[],
  from: string,
  to: string,
  tz: string
): Promise<Map<string, Map<string, Activity>>> {
  const out = new Map<string, Map<string, Activity>>();
  if (!userIds.length) return out;
  const rows = (
    await c.query(
      `select user_id, (created_at at time zone $4)::date::text as d,
              min(created_at) as first, max(created_at) as last, count(*)::int as n
         from audit_log
        where clinic_id = $1 and user_id = any($5::uuid[]) and impersonated_by is null
          and action not like 'attendance.%' and ${BETWEEN("created_at")}
        group by 1, 2`,
      [clinicId, from, to, tz, userIds]
    )
  ).rows as { user_id: string; d: string; first: Date; last: Date; n: number }[];
  for (const r of rows) {
    const m = out.get(r.user_id) ?? new Map<string, Activity>();
    m.set(r.d, { first: new Date(r.first).toISOString(), last: new Date(r.last).toISOString(), count: r.n });
    out.set(r.user_id, m);
  }
  return out;
}

/** One person's days, from the rota, their punches, the fixes and their activity. */
export function daysFor(opts: {
  person: RotaPerson;
  dates: string[];
  tz: string;
  ctx: RotaContext;
  punches: RawPunch[];
  fixes: RawFix[];
  activity: Map<string, Activity> | undefined;
  settings: AttendanceSettings;
  now: DateTime;
}): DaySummary[] {
  const { person, tz } = opts;
  const mine = applyFixes(
    opts.punches.filter((p) => p.member_id === person.id),
    opts.fixes.filter((f) => f.member_id === person.id)
  );
  const dayOf = (at: string) => DateTime.fromISO(at).setZone(tz).toISODate()!;
  return opts.dates.map((date) =>
    summariseDay({
      date,
      tz,
      cell: cellFor(person, date, tz, opts.ctx),
      punches: mine.filter((p) => dayOf(p.at) === date),
      graceMin: opts.settings.graceMin,
      now: opts.now,
      activity: opts.activity?.get(date) ?? null,
    })
  );
}

/** "2026-12" → whether that month is locked for payroll. */
export async function monthLocked(c: PoolClient, clinicId: string, dateISO: string): Promise<boolean> {
  const r = await c.query(
    `select 1 from attendance_months where clinic_id = $1 and month = date_trunc('month', $2::date)::date`,
    [clinicId, dateISO]
  );
  return r.rowCount! > 0;
}

/**
 * Who runs the team's attendance: everybody whose access resolves to
 * `hr.team`. The module is on wherever this is asked (callers check).
 */
export async function teamRunners(
  c: PoolClient,
  clinicId: string
): Promise<{ memberId: string; userId: string; locale: string }[]> {
  const rows = (
    await c.query(
      `select cm.id, cm.user_id, cm.role, cm.is_owner, cm.permissions, u.locale
         from clinic_members cm join users u on u.id = cm.user_id
        where cm.clinic_id = $1 and cm.active`,
      [clinicId]
    )
  ).rows as { id: string; user_id: string; role: MemberRole; is_owner: boolean; permissions: Record<string, unknown> | null; locale: string | null }[];
  return rows
    .filter((m) => resolveCapabilities(m.permissions, { isOwner: m.is_owner, role: m.role })["hr.team"])
    .map((m) => ({ memberId: m.id, userId: m.user_id, locale: m.locale ?? "ar" }));
}

/* ------------------------------------------------------------ networks */

/**
 * Two addresses on one network. IPv4 must match exactly; IPv6 by its first
 * four groups (the /64 a router hands out), because phones rotate the rest.
 */
export function networkKey(ip: string): string {
  const v = ip.trim().toLowerCase().replace(/^::ffff:/, "");
  if (!v.includes(":")) return v;
  const [head, tail] = v.split("::");
  const a = head ? head.split(":") : [];
  const b = tail !== undefined && tail ? tail.split(":") : [];
  const groups = tail !== undefined ? [...a, ...Array(Math.max(0, 8 - a.length - b.length)).fill("0"), ...b] : a;
  return groups
    .slice(0, 4)
    .map((g) => g.replace(/^0+(?=.)/, ""))
    .join(":");
}

export async function onClinicNetwork(c: PoolClient, clinicId: string, ip: string | null): Promise<string | null> {
  if (!ip) return null;
  const key = networkKey(ip);
  const rows = (await c.query(`select id, ip from clinic_networks where clinic_id = $1`, [clinicId])).rows as { id: string; ip: string }[];
  return rows.find((r) => networkKey(r.ip) === key)?.id ?? null;
}

export type ClockState = {
  /** Clocked in now. */
  open: boolean;
  /** The punch that decides it, within the last 20 hours. */
  last: { kind: "in" | "out"; at: string; confidence: "verified" | "likely" | "check"; reasons: string[] } | null;
  /** They have read what is recorded. */
  noticed: boolean;
};

/** Where one person stands right now: in or out, and since when. */
export async function loadClockState(c: PoolClient, clinicId: string, memberId: string): Promise<ClockState> {
  const last = (
    await c.query(
      `select p.kind, p.at, p.confidence, p.reasons from attendance_punches p
        where p.clinic_id = $1 and p.member_id = $2 and p.at > now() - interval '20 hours'
          and not exists (select 1 from attendance_fixes f where f.punch_id = p.id and f.kind = 'void' and f.status = 'approved')
        order by p.at desc limit 1`,
      [clinicId, memberId]
    )
  ).rows[0] as { kind: "in" | "out"; at: Date; confidence: "verified" | "likely" | "check"; reasons: string[] } | undefined;
  const noticed = (await c.query(`select attendance_notice_at from clinic_members where id = $1`, [memberId])).rows[0]?.attendance_notice_at != null;
  return {
    open: last?.kind === "in",
    last: last ? { kind: last.kind, at: new Date(last.at).toISOString(), confidence: last.confidence, reasons: last.reasons } : null,
    noticed,
  };
}
