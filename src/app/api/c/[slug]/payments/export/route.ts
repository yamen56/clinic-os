import { apiClinic, inClinic } from "@/lib/clinic-api";
import { dictForClinic, getLocale } from "@/lib/i18n";
import { asExportFormat } from "@/lib/exports/table";
import { MAX_SHEET_ROWS, paymentsTable } from "@/lib/exports/payments";
import { sendExport, tooMany } from "@/lib/exports/respond";

/**
 * The payments taken in a period — Excel, CSV (the default, as it always was)
 * or PDF. See lib/exports.
 */
export async function GET(req: Request, ctx: { params: Promise<{ slug: string }> }) {
  const { slug } = await ctx.params;
  /*
    `invoices.analytics`, not `invoices`. This file is every payment the clinic
    has ever taken — the same number as the Analytics figures, in a different
    shape — and it was guarded one rung lower than they are. A receptionist who
    had just been stopped from seeing the takings could still download them.

    Since 2026-12-03 Money is a report, and a doctor is shown it only when an
    owner ticks it for them — a partner, typically — so the tick is the whole
    answer here too (migration 0130 cleared the ticks nobody chose).
  */
  const g = await apiClinic(slug, "invoices.analytics");
  if (!g.ok) return g.res;

  const url = new URL(req.url);
  const format = asExportFormat(url.searchParams.get("format"), "csv");
  const range = { from: url.searchParams.get("from"), to: url.searchParams.get("to") };
  const t = await dictForClinic(g.access.clinic.vocabulary);
  const locale = (await getLocale()) === "ar" ? "ar" : "en";

  const { table, over } = await inClinic(g.access, (c) => paymentsTable(c, g.access, range, t, locale));
  if (over) return tooMany(over, MAX_SHEET_ROWS);
  return sendExport({ access: g.access, table, format, action: "payments.export", detail: range });
}
