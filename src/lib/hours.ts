import { DateTime } from "luxon";

/** Weekly hours: per weekday, a list of [open, close] ranges in clinic-local "HH:mm". */
export type WeeklyHours = Record<string, [string, string][]>;

export const DAY_KEYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;

export function dayKey(dt: DateTime): string {
  // luxon: 1 = Monday … 7 = Sunday
  return DAY_KEYS[dt.weekday % 7];
}

export function rangesForDay(hours: WeeklyHours | null | undefined, dt: DateTime): [string, string][] {
  if (!hours) return [];
  return hours[dayKey(dt)] ?? [];
}

/** Minutes since local midnight for "HH:mm". */
export function hmToMin(hm: string): number {
  const [h, m] = hm.split(":").map(Number);
  return h * 60 + (m || 0);
}

export function isWithinHours(hours: WeeklyHours | null | undefined, start: DateTime, end: DateTime): boolean {
  const ranges = rangesForDay(hours, start);
  if (!ranges.length) return false;
  const s = start.hour * 60 + start.minute;
  const e = end.hour * 60 + end.minute || 24 * 60;
  return ranges.some(([o, c]) => s >= hmToMin(o) && e <= hmToMin(c));
}

/**
 * The overlap of two lists of ranges on one day.
 *
 * Both sides are short — a day has one or two ranges — so the pairwise loop is
 * the whole algorithm. An empty result means the two never coincide, which is
 * the correct answer for a doctor whose hours fall entirely outside the
 * clinic's.
 */
function overlap(a: [string, string][], b: [string, string][]): [string, string][] {
  const out: [string, string][] = [];
  for (const [aOpen, aClose] of a) {
    for (const [bOpen, bClose] of b) {
      const open = Math.max(hmToMin(aOpen), hmToMin(bOpen));
      const close = Math.min(hmToMin(aClose), hmToMin(bClose));
      if (close > open) out.push([minToHm(open), minToHm(close)]);
    }
  }
  return out.sort((x, y) => hmToMin(x[0]) - hmToMin(y[0]));
}

/**
 * Hours cut down to a window: the times inside both, day by day.
 *
 * Used for a service booked online only at set times (0129). Unlike
 * `effectiveHours` an empty day in the window is closed, not "no opinion": a
 * service offered on Tuesdays only is not offered on the other six.
 */
export function withinWindow(hours: WeeklyHours, window: WeeklyHours): WeeklyHours {
  const out: WeeklyHours = {};
  for (const day of DAY_KEYS) out[day] = overlap(hours[day] ?? [], window[day] ?? []);
  return out;
}

function minToHm(min: number): string {
  return `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;
}

/** More ranges than this in one day is a mistake, not a split shift. */
const MAX_RANGES_PER_DAY = 6;

const HM = /^([01]\d|2[0-3]):[0-5]\d$/;

/**
 * A week of hours as it should be stored, or null if this cannot be one.
 *
 * Both the staff screen and a doctor's own page write a member's hours, and
 * neither used to look at what they wrote: a range ending before it starts is
 * saved happily and then quietly offers nobody any slots.
 *
 * Always returns all seven days. That is not tidiness: `effectiveHours` reads an
 * empty map as "use the clinic's hours", so a doctor who cleared every day would
 * otherwise be opened for the clinic's whole week by the act of closing it.
 */
export function parseWeeklyHours(raw: unknown): WeeklyHours | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const src = raw as Record<string, unknown>;
  const out: WeeklyHours = {};
  for (const day of DAY_KEYS) {
    const ranges = src[day] ?? [];
    if (!Array.isArray(ranges) || ranges.length > MAX_RANGES_PER_DAY) return null;
    const clean: [string, string][] = [];
    for (const r of ranges) {
      if (!Array.isArray(r) || r.length !== 2) return null;
      const [open, close] = r;
      if (typeof open !== "string" || typeof close !== "string") return null;
      if (!HM.test(open) || !HM.test(close) || hmToMin(close) <= hmToMin(open)) return null;
      clean.push([open, close]);
    }
    clean.sort((x, y) => hmToMin(x[0]) - hmToMin(y[0]));
    for (let i = 1; i < clean.length; i++) {
      if (hmToMin(clean[i][0]) < hmToMin(clean[i - 1][1])) return null;
    }
    out[day] = clean;
  }
  return out;
}

/**
 * A doctor's bookable hours: their own, bounded by the clinic's.
 *
 * This used to return the doctor's hours *instead of* the clinic's, which made
 * a member's row able to open the practice. It did: a doctor on the demo
 * workspace had Sunday saved as 00:00–17:00, and the public page duly offered
 * appointments from midnight — thirty-four slots on Sunday against sixteen on
 * every other day, at hours when nobody is in the building.
 *
 * The clinic's opening hours are the outer bound now. A doctor can be available
 * for less than the clinic is open, never for more: reception, the door and the
 * chair are the clinic's, so an hour the clinic is shut is not an hour anyone
 * can be seen in. A clinic that genuinely runs an evening list widens its own
 * hours, which is the honest place to say so.
 *
 * A doctor with no hours of their own still simply takes the clinic's. A day
 * missing from their map stays closed for them — that is a doctor who does not
 * work Saturdays, not an oversight to be filled in from the clinic.
 */
export function effectiveHours(
  clinicHours: WeeklyHours,
  doctorHours: WeeklyHours | null | undefined
): WeeklyHours {
  if (!doctorHours || Object.keys(doctorHours).length === 0) return clinicHours;
  const out: WeeklyHours = {};
  for (const day of DAY_KEYS) {
    out[day] = overlap(doctorHours[day] ?? [], clinicHours[day] ?? []);
  }
  return out;
}

