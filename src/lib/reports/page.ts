import { inClinic } from "../clinic-api";
import { fmtMoney } from "../dates";
import { asPeriodParam } from "../finance-periods";
import { dictForClinic, getLocale } from "../i18n";
import { requireReportTab } from "./access";
import { firstRecordDate, monthMenu, periodLine, periodOf } from "./period";
import { reportHref, type ReportTab } from "./tabs";

/**
 * What every report page starts from: the gate, the words, the clinic's
 * clock and money, and the period the URL asked for. The gate comes first —
 * nothing below it runs for somebody who may not open this tab.
 */
export async function openReport(slug: string, tab: ReportTab, p: string | undefined) {
  const { access, ra } = await requireReportTab(slug, tab);
  const t = await dictForClinic(access.clinic.vocabulary);
  const locale = (await getLocale()) === "ar" ? "ar" : "en";
  const intl = locale === "ar" ? "ar-JO-u-nu-latn" : "en-GB";
  const tz = access.clinic.timezone;
  const currency = access.clinic.currency;
  const since = await inClinic(access, (c) => firstRecordDate(c, access.clinicId));
  const period = periodOf(tz, asPeriodParam(p), since);
  const F = t.finance;
  return {
    access,
    ra,
    t,
    locale,
    intl,
    tz,
    currency,
    period,
    money: (n: number) => fmtMoney(n, currency, locale),
    count: (n: number) => new Intl.NumberFormat(intl).format(n),
    menu: monthMenu(tz, since, intl, F.allOf),
    line: periodLine(period, intl, { comparedWith: F.comparedWith, allSince: F.allSince }),
    basePath: reportHref(slug, tab),
    /** The export route for this tab, carrying the period. */
    exportHref: `/api/c/${slug}/reports/${tab}/export?p=${encodeURIComponent(period.key)}`,
    tileWords: { more: F.more, less: F.less, same: F.same, morePts: t.reports.morePts, lessPts: t.reports.lessPts },
    trendSub: period.bucket === "day" ? F.byDay : period.bucket === "month" ? F.byMonth : F.byYear,
  };
}

/** Minutes as "24 min", or "1 h 05 min" past the hour. */
export function minutesText(n: number | null, words: { minutes: string; hoursMinutes: string; none: string }): string {
  if (n === null || !Number.isFinite(n)) return words.none;
  const m = Math.round(n);
  if (m < 60) return words.minutes.replace("{n}", String(m));
  return words.hoursMinutes.replace("{h}", String(Math.floor(m / 60))).replace("{m}", String(m % 60).padStart(2, "0"));
}

/** A whole percent, or a dash when there is nothing to divide by. */
export function pctText(part: number, whole: number, none = "—"): string {
  return whole > 0 ? `${Math.round((part / whole) * 100)}%` : none;
}
