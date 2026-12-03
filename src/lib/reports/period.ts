import type { PoolClient } from "pg";
import { DateTime } from "luxon";
import { bucketsOf, fill, periodOf, type Period, type SeriesPoint } from "../finance-analytics";

export { bucketsOf, fill, periodOf, type Period, type SeriesPoint };

/**
 * The stretch of time every report reads, chosen the same way on every tab:
 * this month, this year, all time, or any one month or year from one menu
 * (Yamen, 2026-11-15: "don't put too many options"). `?p=` carries it from
 * tab to tab, so switching from Appointments to Team keeps the same months.
 */

/**
 * Where all time begins and how far back the month menu reaches: the clinic's
 * first appointment, patient file, payment, invoice or expense. One date for
 * the whole section, so `?p=all` means the same stretch on every tab.
 */
export async function firstRecordDate(c: PoolClient, clinicId: string): Promise<Date | null> {
  const r = await c.query(
    `select least(
       (select min(starts_at) from appointments where clinic_id = $1),
       (select min(created_at) from patients where clinic_id = $1),
       (select min(paid_at) from payments where clinic_id = $1),
       (select min(created_at) from invoices where clinic_id = $1),
       (select min(spent_on)::timestamptz from expenses where clinic_id = $1)
     ) as first`,
    [clinicId]
  );
  return (r.rows[0]?.first as Date | null) ?? null;
}

/** One year of the menu: the whole year (past years only), then its months, newest first. */
export type MenuYear = { year: number; whole: { value: string; label: string } | null; months: { value: string; label: string }[] };

/**
 * The menu of single months and years, from the clinic's first record to last
 * month, newest first and grouped by year. This month and this year are the
 * switch beside it, so they are not repeated here; a past year opens with its
 * whole. Ten years at most — a menu, not an archive.
 */
export function monthMenu(tz: string, since: Date | null, intl: string, allOf: string): MenuYear[] {
  if (!since) return [];
  const now = DateTime.now().setZone(tz).startOf("month");
  const first = DateTime.fromJSDate(since).setZone(tz).startOf("month");
  const out: MenuYear[] = [];
  for (let y = now.year; y >= Math.max(first.year, now.year - 9); y--) {
    const months: MenuYear["months"] = [];
    for (let m = 12; m >= 1; m--) {
      const d = DateTime.fromObject({ year: y, month: m, day: 1 }, { zone: tz });
      if (d >= now || d < first) continue;
      months.push({ value: d.toFormat("yyyy-MM"), label: d.setLocale(intl).toFormat("LLLL yyyy") });
    }
    const whole = y < now.year ? { value: String(y), label: allOf.replace("{year}", String(y)) } : null;
    if (months.length || whole) out.push({ year: y, whole, months });
  }
  return out;
}

/** One point of a chart (components/ui/chart `ChartPoint`), said here so this file imports no component. */
export type ChartPoint = { label: string; name?: string; value: number };

/** The chart's points: a short label for under the axis, the full name for the readout. */
export function toChartPoints(rows: SeriesPoint[], period: Period, intl: string): ChartPoint[] {
  const years = new Set(rows.map((r) => r.bucket.slice(0, 4))).size > 1;
  return rows.map((r) => {
    const d = DateTime.fromISO(r.bucket).setLocale(intl);
    return period.bucket === "year"
      ? { label: d.toFormat("yyyy"), name: d.toFormat("yyyy"), value: r.amount }
      : period.bucket === "month"
        ? { label: d.toFormat(years ? "LLL yy" : "LLL"), name: d.toFormat("LLLL yyyy"), value: r.amount }
        : { label: d.toFormat("d LLL"), name: d.toFormat("cccc d LLLL"), value: r.amount };
  });
}

/** The change against the period before, as a whole percentage — or nothing, when there is nothing to measure against. */
export function delta(now: number, before: number): number | null {
  if (!(before > 0)) return null;
  return Math.round(((now - before) / before) * 100);
}

/** The change in a rate, in whole points — 12% against 9% is +3. Nothing when either side has too few to mean anything. */
export function pointsDelta(now: number | null, before: number | null): number | null {
  if (now === null || before === null) return null;
  return Math.round(now - before);
}

/** A share as a whole percent, or null when the base is too small to say anything honest. */
export function rate(part: number, whole: number, min = 1): number | null {
  return whole >= min && whole > 0 ? Math.round((part / whole) * 1000) / 10 : null;
}

/**
 * The line under a report's title: the days it covers and what they are
 * compared with — "1 – 3 Dec 2026 · compared with 1 – 3 Nov 2026" — or, for
 * all time, where it starts.
 */
export function periodLine(
  period: Period,
  intl: string,
  words: { comparedWith: string; allSince: string }
): string {
  const day = (d: DateTime, withYear: boolean) => d.setLocale(intl).toFormat(withYear ? "d LLL yyyy" : "d LLL");
  // Half-open ranges end the day after the last one they cover.
  const span = (from: DateTime, to: DateTime) => {
    const last = to.minus({ days: 1 });
    return `${day(from, from.year !== last.year)} – ${day(last, true)}`;
  };
  return period.compare
    ? `${span(period.from, period.to)} · ${words.comparedWith.replace("{range}", span(period.prevFrom, period.prevTo))}`
    : words.allSince.replace("{date}", day(period.from, true));
}

/** The period's bounds as query parameters: UTC instants for timestamps, calendar days for `date` columns. */
export function bounds(period: Period) {
  return {
    from: period.from.toUTC().toISO()!,
    to: period.to.toUTC().toISO()!,
    prevFrom: period.prevFrom.toUTC().toISO()!,
    prevTo: period.prevTo.toUTC().toISO()!,
    fromDay: period.from.toISODate()!,
    toDay: period.to.toISODate()!,
  };
}
