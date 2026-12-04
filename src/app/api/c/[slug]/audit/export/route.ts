import { NextResponse } from "next/server";
import { apiClinic } from "@/lib/clinic-api";
import { withSystem } from "@/lib/db";
import { hasRecentAuth } from "@/lib/auth";
import { dictForClinic, getLocale } from "@/lib/i18n";
import { asExportFormat } from "@/lib/exports/table";
import { MAX_ACTIVITY_ROWS, activityTable } from "@/lib/exports/activity";
import { sendExport, tooMany } from "@/lib/exports/respond";
import { parseFilters } from "@/lib/activity-log";

/**
 * The Activity log as Excel, CSV or PDF, filtered as it is on screen.
 *
 * It lists which patients' files were opened and by whom, so it asks for the
 * password again, like the full patient export, and the export is itself a
 * line in the log (`activity.export`).
 */
export async function GET(req: Request, ctx: { params: Promise<{ slug: string }> }) {
  const { slug } = await ctx.params;
  const g = await apiClinic(slug, "settings.audit");
  if (!g.ok) return g.res;
  if (!(await hasRecentAuth(g.access.session.sessionId))) {
    return NextResponse.json({ error: "reauth_required" }, { status: 403 });
  }

  const url = new URL(req.url);
  const format = asExportFormat(url.searchParams.get("format"), "xlsx");
  const filters = parseFilters(Object.fromEntries(url.searchParams));
  const t = await dictForClinic(g.access.clinic.vocabulary);
  const locale = (await getLocale()) === "ar" ? "ar" : "en";

  const { table, over } = await withSystem((c) => activityTable(c, g.access, filters, t, locale));
  if (over) return tooMany(MAX_ACTIVITY_ROWS + 1, MAX_ACTIVITY_ROWS);
  return sendExport({ access: g.access, table, format, action: "activity.export", detail: { ...filters } });
}
