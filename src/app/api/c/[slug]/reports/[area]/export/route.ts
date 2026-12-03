import { NextResponse } from "next/server";
import { apiClinic, inClinic } from "@/lib/clinic-api";
import { asPeriodParam } from "@/lib/finance-periods";
import { dictForClinic, getLocale } from "@/lib/i18n";
import { asExportFormat } from "@/lib/exports/table";
import { MAX_SHEET_ROWS } from "@/lib/exports/payments";
import { sendExport, tooMany } from "@/lib/exports/respond";
import { reportAccess } from "@/lib/reports/access";
import { firstRecordDate, periodOf } from "@/lib/reports/period";
import { REPORT_EXPORT_AREAS, reportTable, type ReportExportArea } from "@/lib/reports/exports";

/**
 * A report's list as a file — Excel (the default), CSV or PDF (lib/exports).
 *
 * The same gate as the report's own page: the member must be able to open
 * this tab (lib/reports/access). Membership alone opens nothing here. The
 * period is rebuilt from `p` on the server, the way the page reads it, never
 * taken as raw dates. Money's download is the payments export, as before.
 */
export async function GET(req: Request, ctx: { params: Promise<{ slug: string; area: string }> }) {
  const { slug, area } = await ctx.params;
  if (!(REPORT_EXPORT_AREAS as string[]).includes(area)) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const g = await apiClinic(slug);
  if (!g.ok) return g.res;
  const ra = reportAccess(g.access);
  if (!ra.tabs.includes(area as ReportExportArea)) return NextResponse.json({ error: "forbidden" }, { status: 403 });

  const url = new URL(req.url);
  const format = asExportFormat(url.searchParams.get("format"), "xlsx");
  const key = asPeriodParam(url.searchParams.get("p"));
  const t = await dictForClinic(g.access.clinic.vocabulary);
  const locale = (await getLocale()) === "ar" ? "ar" : "en";

  const { table, over } = await inClinic(g.access, async (c) => {
    const period = periodOf(g.access.clinic.timezone, key, await firstRecordDate(c, g.access.clinicId));
    return reportTable(c, g.access, ra, area as ReportExportArea, period, t, locale);
  });
  if (over) return tooMany(over, MAX_SHEET_ROWS);
  return sendExport({ access: g.access, table, format, action: `reports.${area}.export`, detail: { p: key } });
}
