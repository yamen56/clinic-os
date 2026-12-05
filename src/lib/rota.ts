import type { PoolClient } from "pg";
import { DateTime } from "luxon";
import { effectiveHours, hmToMin, parseWeeklyHours, rangesForDay, type WeeklyHours } from "./hours";

/**
 * The rota (HR, 2026-12-05): who works when, day by day.
 *
 * Three things decide a person's day, strongest first:
 *
 *   1. a day off (doctor_time_off, 0124) — "away", whatever else is set;
 *   2. a rota row for that date (rota_days, 0136) — different hours, or off;
 *   3. their usual week (clinic_members.working_hours) — for a doctor the
 *      clinic's hours when they have none of their own, since those are the
 *      hours they can be booked; for anybody else, no usual week means no set
 *      hours, not "every hour the clinic is open".
 *
 * A day the clinic is closed (clinics.blocked_dates) is closed for everybody
 * unless a rota row says somebody works it anyway. On call is separate: a
 * second row kind that sits on top of whatever the day is.
 *
 * Pure apart from the two loaders at the bottom, and free of server imports,
 * so the client can recompute a cell after a save without asking again.
 */

export type Range = [string, string];
export type RotaKind = "work" | "off" | "on_call";
export type RotaRole = "doctor" | "receptionist" | "other";

export type RotaRow = {
  member_id: string;
  on_date: string;
  kind: RotaKind;
  ranges: Range[];
  note: string;
};

export type RotaPerson = {
  id: string;
  userId: string;
  name: string;
  role: RotaRole;
  title: string | null;
  /** Their own usual week; null when they have none. */
  usual: WeeklyHours | null;
};

export type DayState = "work" | "off" | "away" | "closed" | "none";

export type DayCell = {
  date: string;
  state: DayState;
  /** The hours they are in, when `state` is work. */
  ranges: Range[];
  /** A rota row decides this day, rather than their usual week. */
  changed: boolean;
  onCall: Range[] | null;
  note: string;
};

export type RotaContext = {
  clinicHours: WeeklyHours;
  blocked: Set<string>;
  /** member id → yyyy-MM-dd → the rows for that day. */
  rows: Map<string, Map<string, RotaRow[]>>;
  /** member id → inclusive [from, to] ranges of days off. */
  away: Map<string, [string, string][]>;
};

const HM = /^([01]\d|2[0-3]):[0-5]\d$/;

/** Ranges as typed: valid times, each ending after it starts, none overlapping. Null when not. */
export function cleanRanges(raw: unknown): Range[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 6) return null;
  const out: Range[] = [];
  for (const r of raw) {
    if (!Array.isArray(r) || r.length !== 2) return null;
    const [a, b] = r;
    if (typeof a !== "string" || typeof b !== "string" || !HM.test(a)) return null;
    // "24:00" is how a person writes "till midnight"; stored as the last minute.
    const end = b === "24:00" ? "23:59" : b;
    if (!HM.test(end) || hmToMin(end) <= hmToMin(a)) return null;
    out.push([a, end]);
  }
  out.sort((x, y) => hmToMin(x[0]) - hmToMin(y[0]));
  for (let i = 1; i < out.length; i++) if (hmToMin(out[i][0]) < hmToMin(out[i - 1][1])) return null;
  return out;
}

/** The usual hours of one weekday, before any rota row or day off. */
export function usualRanges(person: Pick<RotaPerson, "role" | "usual">, clinicHours: WeeklyHours, day: DateTime): Range[] | null {
  if (person.role === "doctor") return rangesForDay(effectiveHours(clinicHours, person.usual), day);
  if (!person.usual) return null;
  return rangesForDay(person.usual, day);
}

export function cellFor(person: RotaPerson, dateISO: string, tz: string, ctx: RotaContext): DayCell {
  const day = DateTime.fromISO(dateISO, { zone: tz });
  const rows = ctx.rows.get(person.id)?.get(dateISO) ?? [];
  const hoursRow = rows.find((r) => r.kind === "work" || r.kind === "off");
  const onCallRow = rows.find((r) => r.kind === "on_call");
  const base: DayCell = {
    date: dateISO,
    state: "none",
    ranges: [],
    changed: !!hoursRow,
    onCall: onCallRow ? onCallRow.ranges : null,
    note: hoursRow?.note || onCallRow?.note || "",
  };
  if ((ctx.away.get(person.id) ?? []).some(([a, b]) => a <= dateISO && dateISO <= b)) return { ...base, state: "away" };
  if (hoursRow?.kind === "work") return { ...base, state: "work", ranges: hoursRow.ranges };
  if (hoursRow?.kind === "off") return { ...base, state: "off" };
  if (ctx.blocked.has(dateISO)) return { ...base, state: "closed" };
  const usual = usualRanges(person, ctx.clinicHours, day);
  if (usual === null) return { ...base, state: "none" };
  return usual.length ? { ...base, state: "work", ranges: usual } : { ...base, state: "off" };
}

/** "09:00–14:00 · 17:00–21:00" */
export function rangesText(ranges: Range[]): string {
  return ranges.map(([a, b]) => `${a}–${b === "23:59" ? "24:00" : b}`).join(" · ");
}

/** Whether a clinic-local minute of the day falls inside these ranges. */
export function inRanges(ranges: Range[], minute: number): boolean {
  return ranges.some(([a, b]) => minute >= hmToMin(a) && minute < hmToMin(b) + (b === "23:59" ? 1 : 0));
}

/** The Sunday a week starts on, as the calendar counts weeks. */
export function weekStartOf(day: DateTime): DateTime {
  return day.startOf("day").minus({ days: day.weekday % 7 });
}

export type Coverage = { date: string; bookings: number; uncovered: number };

/**
 * Each day's bookings against the people on the rota.
 *
 * "Uncovered" is a booking that starts when no receptionist and no other
 * non-doctor member is working — nobody at the desk to receive the patient.
 * Only counted in a clinic that has such staff at all: a doctor working on
 * their own is not short of a receptionist.
 */
export function coverageFor(
  people: RotaPerson[],
  cells: Map<string, DayCell[]>,
  days: string[],
  bookings: { date: string; minute: number }[]
): Coverage[] {
  const desk = people.filter((p) => p.role !== "doctor");
  return days.map((date, i) => {
    const todays = bookings.filter((b) => b.date === date);
    const working = desk.map((p) => cells.get(p.id)?.[i]).filter((c): c is DayCell => !!c && c.state === "work");
    const uncovered = desk.length ? todays.filter((b) => !working.some((c) => inRanges(c.ranges, b.minute))).length : 0;
    return { date, bookings: todays.length, uncovered };
  });
}

/* ------------------------------------------------------------------ loaders */

export async function loadRotaPeople(c: PoolClient, clinicId: string, memberId?: string): Promise<RotaPerson[]> {
  const rows = (
    await c.query(
      `select m.id, m.user_id, u.full_name, m.role, m.title, m.working_hours
         from clinic_members m join users u on u.id = m.user_id
        where m.clinic_id = $1 and m.active and ($2::uuid is null or m.id = $2)
        order by case m.role when 'doctor' then 0 when 'receptionist' then 1 else 2 end, u.full_name`,
      [clinicId, memberId ?? null]
    )
  ).rows as { id: string; user_id: string; full_name: string; role: RotaRole; title: string | null; working_hours: unknown }[];
  return rows.map((r) => {
    const usual = parseWeeklyHours(r.working_hours);
    return {
      id: r.id,
      userId: r.user_id,
      name: r.full_name,
      role: r.role,
      title: r.title,
      usual: usual && Object.values(usual).some((d) => d.length) ? usual : null,
    };
  });
}

/** Everything `cellFor` needs for the days from..to (inclusive, clinic dates). */
export async function loadRotaContext(
  c: PoolClient,
  clinicId: string,
  from: string,
  to: string,
  memberId?: string
): Promise<RotaContext> {
  const clinic = (await c.query(`select working_hours, blocked_dates from clinics where id = $1`, [clinicId])).rows[0] as
    | { working_hours: unknown; blocked_dates: unknown }
    | undefined;
  const rows = (
    await c.query(
      `select member_id, on_date::text as on_date, kind, ranges, note from rota_days
        where clinic_id = $1 and on_date between $2::date and $3::date and ($4::uuid is null or member_id = $4)`,
      [clinicId, from, to, memberId ?? null]
    )
  ).rows as RotaRow[];
  const off = (
    await c.query(
      `select member_id, starts_on::text as starts_on, ends_on::text as ends_on from doctor_time_off
        where clinic_id = $1 and ends_on >= $2::date and starts_on <= $3::date and ($4::uuid is null or member_id = $4)`,
      [clinicId, from, to, memberId ?? null]
    )
  ).rows as { member_id: string; starts_on: string; ends_on: string }[];

  const byMember = new Map<string, Map<string, RotaRow[]>>();
  for (const r of rows) {
    const days = byMember.get(r.member_id) ?? new Map<string, RotaRow[]>();
    days.set(r.on_date, [...(days.get(r.on_date) ?? []), r]);
    byMember.set(r.member_id, days);
  }
  const away = new Map<string, [string, string][]>();
  for (const r of off) away.set(r.member_id, [...(away.get(r.member_id) ?? []), [r.starts_on, r.ends_on]]);
  const blocked = Array.isArray(clinic?.blocked_dates) ? (clinic!.blocked_dates as unknown[]).map(String) : [];
  return {
    clinicHours: parseWeeklyHours(clinic?.working_hours) ?? {},
    blocked: new Set(blocked),
    rows: byMember,
    away,
  };
}
