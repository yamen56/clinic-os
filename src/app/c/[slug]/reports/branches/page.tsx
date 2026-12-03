import Link from "next/link";
import { PageHeader, Card } from "@/components/ui/card";
import { branchFigures } from "@/lib/branches-report";
import { fmtMoney } from "@/lib/dates";
import { branchesFor } from "@/lib/reports/access";
import { openReport } from "@/lib/reports/page";
import { PeriodPicker } from "@/components/reports/period-picker";

/**
 * The clinic's branches side by side (2026-11-27; a tab of Reports since
 * 2026-12-03): one row per branch the person may read the takings of, and a
 * total — the owner's question "how are my clinics doing", answered without
 * opening each one.
 *
 * Only branches in this clinic's group, and only those where the person holds
 * Money (`invoices.analytics`) there (lib/reports/access `branchesFor`). Each
 * branch is read in its own context, by its own clock (lib/branches-report).
 */
export default async function BranchesReport({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<{ p?: string }>;
}) {
  const { slug } = await params;
  const { p } = await searchParams;
  const r = await openReport(slug, "branches", p);
  const { access, t, period, locale } = r;
  const B = t.reports.branches;
  const rows = await branchFigures(access.session.user.id, branchesFor(access), locale, period.key);
  // One currency is the ordinary case; a group across countries gets no misleading sum.
  const oneCurrency = new Set(rows.map((x) => x.currency)).size === 1;
  const sum = (k: "today" | "collected" | "owed" | "newPatients" | "noShows") => rows.reduce((a, x) => a + x[k], 0);
  const money = (n: number, cur: string) => fmtMoney(n, cur, locale);
  const cols = [B.today, B.collected, t.branches.owed, B.newPatients, B.noShows];

  return (
    <div data-report="branches">
      <PageHeader title={t.branches.title} sub={`${r.line} · ${B.sub}`} />
      <PeriodPicker basePath={r.basePath} current={period.key} menu={r.menu} />
      <Card className="overflow-x-auto">
        <table className="w-full min-w-[640px] text-sm" data-branches-report>
          <thead>
            <tr className="border-b border-line text-[0.75rem] text-ink-500">
              <th className="px-4 py-3 text-start font-medium">{t.branches.branch}</th>
              {cols.map((c) => (
                <th key={c} className="px-4 py-3 text-end font-medium">
                  {c}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {rows.map((x) => (
              <tr key={x.slug} data-branch-row={x.slug}>
                <td className="px-4 py-3">
                  <Link href={`/c/${x.slug}`} className="font-medium text-ink-900 hover:underline">
                    {x.name}
                  </Link>
                </td>
                <td className="px-4 py-3 text-end tnum">{x.today}</td>
                <td className="px-4 py-3 text-end tnum">{money(x.collected, x.currency)}</td>
                <td className="px-4 py-3 text-end tnum">{money(x.owed, x.currency)}</td>
                <td className="px-4 py-3 text-end tnum">{x.newPatients}</td>
                <td className="px-4 py-3 text-end tnum">{x.noShows}</td>
              </tr>
            ))}
          </tbody>
          {oneCurrency && rows.length > 0 && (
            <tfoot>
              <tr className="border-t border-line font-semibold" data-branches-total>
                <td className="px-4 py-3">{t.branches.total}</td>
                <td className="px-4 py-3 text-end tnum">{sum("today")}</td>
                <td className="px-4 py-3 text-end tnum">{money(sum("collected"), rows[0].currency)}</td>
                <td className="px-4 py-3 text-end tnum">{money(sum("owed"), rows[0].currency)}</td>
                <td className="px-4 py-3 text-end tnum">{sum("newPatients")}</td>
                <td className="px-4 py-3 text-end tnum">{sum("noShows")}</td>
              </tr>
            </tfoot>
          )}
        </table>
      </Card>
    </div>
  );
}
