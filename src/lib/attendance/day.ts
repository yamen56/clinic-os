import { DateTime } from "luxon";
import { hmToMin } from "../hours";
import type { DayCell, Range } from "../rota";
import type { Confidence, Reason } from "./evidence";

/**
 * One person's day at work, worked out from what they were expected to do (the
 * rota) and what they did (their punches, as corrected) — HR step 2, 2026-12-05.
 *
 * Nothing here is stored. A correction approved next week changes last
 * Tuesday the moment it is approved, and the punches underneath never move.
 * Pure, so the page, the worker and the QA script agree.
 */

export type PunchWay = "phone" | "desk" | "kiosk" | "passkey" | "device" | "auto" | "fix";

export type RawPunch = {
  id: string;
  member_id: string;
  kind: "in" | "out";
  at: Date | string;
  way: Exclude<PunchWay, "fix">;
  confidence: Confidence;
  reasons: string[];
  evidence?: Record<string, unknown>;
  /** A photo safeguard picture is on file (and not yet purged). */
  photo?: boolean;
};

export type RawFix = {
  id: string;
  member_id: string;
  kind: "add" | "void" | "accept";
  punch_kind: "in" | "out" | null;
  at: Date | string | null;
  punch_id: string | null;
  reason: string;
  status: "pending" | "approved" | "rejected";
};

/** A punch as the day counts it. */
export type Punch = {
  id: string;
  kind: "in" | "out";
  /** ISO instant. */
  at: string;
  way: PunchWay;
  confidence: Confidence;
  reasons: Reason[];
  /** Looked at and believed, by an approved "accept". */
  accepted: boolean;
  /** Set aside by an approved "void": shown struck through, not counted. */
  voided: boolean;
  /** The approved fix that added it. */
  fixId: string | null;
  /** A photo was taken with it, still on file. */
  photo: boolean;
};

const iso = (v: Date | string) => (v instanceof Date ? v.toISOString() : new Date(v).toISOString());

/** Punches plus approved fixes, in time order. Voided punches stay, marked, so the screen can show them. */
export function applyFixes(punches: RawPunch[], fixes: RawFix[]): Punch[] {
  const approved = fixes.filter((f) => f.status === "approved");
  const voided = new Set(approved.filter((f) => f.kind === "void").map((f) => f.punch_id));
  const accepted = new Set(approved.filter((f) => f.kind === "accept").map((f) => f.punch_id));
  const out: Punch[] = punches.map((p) => ({
    id: p.id,
    kind: p.kind,
    at: iso(p.at),
    way: p.way,
    confidence: p.confidence,
    reasons: p.reasons as Reason[],
    accepted: accepted.has(p.id),
    voided: voided.has(p.id),
    fixId: null,
    photo: p.photo === true,
  }));
  for (const f of approved) {
    if (f.kind !== "add" || !f.at || !f.punch_kind) continue;
    out.push({
      id: `fix:${f.id}`,
      kind: f.punch_kind,
      at: iso(f.at),
      way: "fix",
      confidence: "verified",
      reasons: [],
      accepted: true,
      voided: false,
      fixId: f.id,
      photo: false,
    });
  }
  return out.sort((a, b) => a.at.localeCompare(b.at));
}

export type Session = { in: Punch | null; out: Punch | null };

export type DayStatus =
  | "upcoming" // a day still to come, or today before the hours start
  | "off" // nothing expected and nothing done
  | "not_in" // today, the hours have started, no clock-in yet
  | "working" // clocked in now
  | "done" // in and out
  | "absent" // expected, never came
  | "no_out"; // a past day left clocked in

export type DayFlag =
  | "late"
  | "early"
  | "over"
  | "absent"
  | "no_out"
  | "no_in"
  | "check"
  | "worked_without_clock"
  | "active_after_out";

export type Activity = { first: string; last: string; count: number };

export type DaySummary = {
  date: string;
  expected: Range[];
  expectedMin: number;
  sessions: Session[];
  /** Every punch of the day, voided ones included. */
  punches: Punch[];
  workedMin: number;
  lateMin: number;
  earlyMin: number;
  overMin: number;
  absentMin: number;
  status: DayStatus;
  flags: DayFlag[];
  activity: Activity | null;
};

/** Things the owner should look at: a doubtful punch, a day left open, work done without a clock-in. */
export const LOOK_FLAGS: ReadonlySet<DayFlag> = new Set(["check", "no_out", "no_in", "worked_without_clock"]);
export const needsLook = (d: DaySummary) => d.flags.some((f) => LOOK_FLAGS.has(f));

/** Few enough app actions that they are somebody glancing at their phone, not a day's work. */
const ACTIVITY_WORK = 5;
/** Busy in the app this long after clocking out. */
const AFTER_OUT_MIN = 30;

export function summariseDay(opts: {
  date: string;
  tz: string;
  cell: DayCell;
  punches: Punch[];
  graceMin: number;
  now: DateTime;
  activity?: Activity | null;
}): DaySummary {
  const { date, tz, cell, graceMin, now } = opts;
  const dayStart = DateTime.fromISO(date, { zone: tz }).startOf("day");
  const minOf = (at: string) => Math.round(DateTime.fromISO(at).setZone(tz).diff(dayStart, "minutes").minutes);
  const today = now.setZone(tz).toISODate()!;
  const nowMin = Math.round(now.setZone(tz).diff(dayStart, "minutes").minutes);
  const isToday = date === today;
  const isPast = date < today;

  const expected: Range[] = cell.state === "work" ? cell.ranges : [];
  const rangeMin = (r: Range) => [hmToMin(r[0]), hmToMin(r[1]) + (r[1] === "23:59" ? 1 : 0)] as const;
  const expectedMin = expected.reduce((n, r) => {
    const [s, e] = rangeMin(r);
    return n + Math.max(0, e - s);
  }, 0);

  // Pair ins with outs. An in while one is open leaves the first one open-ended.
  const counted = opts.punches.filter((p) => !p.voided);
  const sessions: Session[] = [];
  let open: Punch | null = null;
  for (const p of counted) {
    if (p.kind === "in") {
      if (open) sessions.push({ in: open, out: null });
      open = p;
    } else if (open) {
      sessions.push({ in: open, out: p });
      open = null;
    } else {
      sessions.push({ in: null, out: p });
    }
  }
  if (open) sessions.push({ in: open, out: null });

  // Minutes worked: closed sessions; an open one today counts up to now.
  const spans: [number, number][] = [];
  for (const s of sessions) {
    if (!s.in) continue;
    const a = minOf(s.in.at);
    const b = s.out ? minOf(s.out.at) : isToday ? Math.max(a, nowMin) : null;
    if (b !== null && b > a) spans.push([a, b]);
  }
  const workedMin = spans.reduce((n, [a, b]) => n + (b - a), 0);

  // Each expected stretch against the session that covers it.
  let lateMin = 0;
  let earlyMin = 0;
  let absentMin = 0;
  let notYet = false;
  for (const r of expected) {
    const [s, e] = rangeMin(r);
    const hit = sessions.find((x) => {
      if (!x.in) return false;
      const a = minOf(x.in.at);
      const b = x.out ? minOf(x.out.at) : isToday ? Math.max(a, nowMin) : 24 * 60;
      return a < e && b > s;
    });
    if (!hit) {
      if (isPast || (isToday && nowMin >= e)) absentMin += e - s;
      else if (isToday && nowMin >= s + graceMin) notYet = true;
      continue;
    }
    const a = minOf(hit.in!.at);
    if (a > s + graceMin) lateMin += a - s;
    if (hit.out) {
      const b = minOf(hit.out.at);
      if (b < e - graceMin) earlyMin += e - b;
    }
  }

  // Over: worked past what was expected. On a day off, all of it; with no set hours at all, none of it.
  const dayOver = isPast || (isToday && !open);
  let overMin = 0;
  if (dayOver) {
    if (cell.state === "work") overMin = Math.max(0, workedMin - expectedMin);
    else if (cell.state === "off" || cell.state === "closed" || cell.state === "away") overMin = workedMin;
    if (overMin <= graceMin) overMin = 0;
  }

  let status: DayStatus;
  if (date > today) status = "upcoming";
  else if (!sessions.length) {
    if (!expected.length) status = "off";
    else if (isPast || absentMin >= expectedMin) status = "absent";
    // A morning missed with the evening still to come is "not in" too.
    else if (notYet || absentMin > 0) status = "not_in";
    else status = "upcoming";
  } else if (open) status = isToday ? "working" : "no_out";
  else status = "done";

  const flags: DayFlag[] = [];
  if (lateMin) flags.push("late");
  if (earlyMin) flags.push("early");
  if (overMin) flags.push("over");
  if (status === "absent" || (sessions.length && absentMin)) flags.push("absent");
  if (status === "no_out") flags.push("no_out");
  if (sessions.some((s) => !s.in)) flags.push("no_in");
  if (counted.some((p) => p.confidence === "check" && !p.accepted)) flags.push("check");

  const act = opts.activity ?? null;
  if (act && act.count >= ACTIVITY_WORK && !sessions.length && (isPast || isToday)) flags.push("worked_without_clock");
  const last = sessions[sessions.length - 1];
  if (act && last?.out && !open && minOf(act.last) > minOf(last.out.at) + AFTER_OUT_MIN) flags.push("active_after_out");

  return {
    date,
    expected,
    expectedMin,
    sessions,
    punches: opts.punches,
    workedMin,
    lateMin,
    earlyMin,
    overMin,
    absentMin,
    status,
    flags,
    activity: act,
  };
}

export type MonthTotals = {
  daysWorked: number;
  workedMin: number;
  expectedMin: number;
  lateDays: number;
  lateMin: number;
  earlyMin: number;
  overMin: number;
  absentDays: number;
  toLook: number;
};

export function monthTotals(days: DaySummary[]): MonthTotals {
  const t: MonthTotals = { daysWorked: 0, workedMin: 0, expectedMin: 0, lateDays: 0, lateMin: 0, earlyMin: 0, overMin: 0, absentDays: 0, toLook: 0 };
  for (const d of days) {
    if (d.status === "upcoming") continue;
    if (d.workedMin > 0) t.daysWorked++;
    t.workedMin += d.workedMin;
    t.expectedMin += d.expectedMin;
    if (d.lateMin) t.lateDays++;
    t.lateMin += d.lateMin;
    t.earlyMin += d.earlyMin;
    t.overMin += d.overMin;
    if (d.status === "absent") t.absentDays++;
    if (needsLook(d)) t.toLook++;
  }
  return t;
}

/** "7:05" — hours and minutes, the way a timesheet reads. */
export function hm(min: number): string {
  const m = Math.max(0, Math.round(min));
  return `${Math.floor(m / 60)}:${String(m % 60).padStart(2, "0")}`;
}
