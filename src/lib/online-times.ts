import { DateTime } from "luxon";
import { DAY_KEYS, parseWeeklyHours, type WeeklyHours } from "./hours";

/**
 * When a service may be booked online (migration 0129).
 *
 * `hours` null means whenever the clinic and the doctor are open; a day missing
 * from it is closed for the service. `from` and `until` are its first and last
 * bookable days, yyyy-MM-dd, either open-ended.
 */
export type OnlineTimes = { hours: WeeklyHours | null; from: string | null; until: string | null };

export const ANY_TIME: OnlineTimes = { hours: null, from: null, until: null };

/** Whether anything narrows when the service can be booked. */
export const isTimed = (t: OnlineTimes) => !!(t.hours || t.from || t.until);

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

/** What a client sent, checked: null when it cannot be a service's online times. */
export function parseOnlineTimes(raw: unknown): OnlineTimes | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as { hours?: unknown; from?: unknown; until?: unknown };
  let hours: WeeklyHours | null = null;
  if (r.hours != null) {
    hours = parseWeeklyHours(r.hours);
    if (!hours) return null;
    // A week with no hours at all would hide the service for good: that is "not bookable online", a different switch.
    if (!DAY_KEYS.some((d) => hours![d].length)) return null;
  }
  const day = (v: unknown) => (v == null || v === "" ? null : typeof v === "string" && ISO_DAY.test(v) && DateTime.fromISO(v).isValid ? v : undefined);
  const from = day(r.from);
  const until = day(r.until);
  if (from === undefined || until === undefined) return null;
  if (from && until && from > until) return null;
  return { hours, from, until };
}

/** Days that share the same hours, together, in the order of the week. */
export function sameHourDays(hours: WeeklyHours): { days: (typeof DAY_KEYS)[number][]; ranges: [string, string][] }[] {
  const out: { days: (typeof DAY_KEYS)[number][]; ranges: [string, string][] }[] = [];
  for (const d of DAY_KEYS) {
    const ranges = hours[d] ?? [];
    if (!ranges.length) continue;
    const key = JSON.stringify(ranges);
    const g = out.find((x) => JSON.stringify(x.ranges) === key);
    if (g) g.days.push(d);
    else out.push({ days: [d], ranges });
  }
  return out;
}

const fmtLocale = (locale: "ar" | "en") => (locale === "ar" ? "ar-JO-u-nu-latn" : "en-GB");

/** A day of the week, short, in the reader's language. */
export function dayShort(d: (typeof DAY_KEYS)[number], locale: "ar" | "en"): string {
  const i = DAY_KEYS.indexOf(d);
  return DateTime.fromObject({ weekday: (i === 0 ? 7 : i) as 1 | 2 | 3 | 4 | 5 | 6 | 7 }).setLocale(fmtLocale(locale)).toFormat("ccc");
}

/** "16:00" as the reader says it: "4 pm", "4:30 pm", "٤ م" with Latin digits. */
export function timeWords(hm: string, locale: "ar" | "en"): string {
  const [h, m] = hm.split(":").map(Number);
  const t = DateTime.fromObject({ hour: h, minute: m || 0 }).setLocale(fmtLocale(locale));
  return t.toFormat(m ? "h:mm a" : "h a");
}

/** A day, as the reader says it: "1 Dec", "١ ديسمبر" with Latin digits. */
export function dayWords(iso: string, locale: "ar" | "en"): string {
  return DateTime.fromISO(iso).setLocale(fmtLocale(locale)).toFormat("d LLL yyyy");
}

/**
 * The times in a line: "Sun, Tue 4 pm–8 pm · Thu 10 am–12 pm". Null when the
 * service has no weekly times of its own.
 */
export function describeHours(hours: WeeklyHours | null, locale: "ar" | "en"): string | null {
  if (!hours) return null;
  const groups = sameHourDays(hours);
  if (!groups.length) return null;
  const sep = locale === "ar" ? "، " : ", ";
  return groups
    .map((g) => `${daysWords(g.days, locale)} ${g.ranges.map(([a, b]) => `${timeWords(a, locale)}–${timeWords(b, locale)}`).join(sep)}`)
    .join(" · ");
}

/** Days as said: "Every day", "Sun–Thu", "Sat, Mon" — three or more in a row read as a run. */
function daysWords(days: (typeof DAY_KEYS)[number][], locale: "ar" | "en"): string {
  if (days.length === 7) return locale === "ar" ? "كل يوم" : "Every day";
  const idx = days.map((d) => DAY_KEYS.indexOf(d)).sort((a, b) => a - b);
  const runs: number[][] = [];
  for (const i of idx) {
    const last = runs[runs.length - 1];
    if (last && i === last[last.length - 1] + 1) last.push(i);
    else runs.push([i]);
  }
  const sep = locale === "ar" ? "، " : ", ";
  return runs
    .flatMap((r) =>
      r.length >= 3
        ? [`${dayShort(DAY_KEYS[r[0]], locale)}–${dayShort(DAY_KEYS[r[r.length - 1]], locale)}`]
        : r.map((i) => dayShort(DAY_KEYS[i], locale))
    )
    .join(sep);
}

/** The days in a line: "From 1 Dec 2026", "Until 31 Dec 2026", "1 Dec – 31 Dec 2026". Null when open-ended. */
export function describeDays(t: OnlineTimes, locale: "ar" | "en", words: { from: string; until: string }): string | null {
  if (t.from && t.until) return `${dayWords(t.from, locale)} – ${dayWords(t.until, locale)}`;
  if (t.from) return words.from.replace("{date}", dayWords(t.from, locale));
  if (t.until) return words.until.replace("{date}", dayWords(t.until, locale));
  return null;
}
