import Link from "next/link";
import { inClinic } from "@/lib/clinic-api";
import { round2 } from "@/lib/invoices";
import { financeAnalytics } from "@/lib/finance-analytics";
import { openReport } from "@/lib/reports/page";
import { loadInsights } from "@/lib/reports/insights";
import { delta, toChartPoints } from "@/lib/reports/period";
import { PageHeader, Card, CardHeader } from "@/components/ui/card";
import { buttonClass } from "@/components/ui/button-class";
import { ExportMenu } from "@/components/export-menu";
import { AreaTrend, ColumnChart, RankedRow as Row } from "@/components/ui/chart";
import { PeriodPicker } from "@/components/reports/period-picker";
import { Tile, type TileProps } from "@/components/reports/tile";
import { InsightList } from "@/components/reports/insight-list";
import { DefLine, Quiet } from "@/components/reports/bits";

/**
 * The clinic's money, in depth — Finance → Analytics until 2026-12-03, when
 * it became the Money report.
 *
 * The invoices screen is for working: raise one, take its payment, check the
 * day against the drawer. This one is for reading — what came in over a
 * period and how that compares with the period before, what was invoiced,
 * what went out, what was kept, who pays how, what earns, and who still owes.
 *
 * Behind `invoices.analytics` ("Money" under Reports), which no job starts
 * with: an owner ticks it for the person who should see the takings — since
 * this release that may be a partner doctor, whose invoice list stays their
 * own. Two parts answer to grants of their own: what was spent needs
 * `expenses`, and the doctors' shares need whoever holds the clinic.
 */
export default async function MoneyReport({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<{ p?: string }>;
}) {
  const { slug } = await params;
  const { p } = await searchParams;
  const r = await openReport(slug, "money", p);
  const { access, ra, t, period, intl, locale, currency } = r;
  const F = t.finance;
  const R = t.reports;
  const money = r.money;

  const { a, insights } = await inClinic(access, async (c) => ({
    a: await financeAnalytics(
      c,
      { clinicId: access.clinicId, tz: r.tz, period, dental: ra.modules.dental },
      { spend: ra.spend, shares: ra.shares }
    ),
    insights: await loadInsights(c, access, ra, ["money"]),
  }));

  const trend = (rows: typeof a.series) => toChartPoints(rows, period, intl);

  /*
    What was kept. Sales tax comes off because it was never the clinic's, the
    doctors' shares only for a reader who may know them, and what was spent only
    for one who may see it — so the chain stops where this member's sight does,
    rather than ending in a figure that is quietly missing a number.
  */
  const kept = a.spend ? round2(a.collected - (a.tax ?? 0) - (a.commission ?? 0) - a.spend.total) : null;

  const tiles: TileProps[] = [
    {
      label: F.collected,
      value: money(a.collected),
      delta: period.compare ? delta(a.collected, a.collectedPrev) : null,
      upIsGood: true,
      sub: F.paymentsCount.replace("{n}", String(a.payments)),
      hook: "collected",
    },
    {
      label: F.invoiced,
      value: money(a.invoiced),
      delta: period.compare ? delta(a.invoiced, a.invoicedPrev) : null,
      upIsGood: true,
      sub: F.invoicesCount.replace("{n}", String(a.invoices)),
      hook: "invoiced",
    },
    ...(a.spend
      ? [
          {
            label: F.spent,
            value: money(a.spend.total),
            delta: period.compare ? delta(a.spend.total, a.spend.prev) : null,
            upIsGood: false,
            sub: a.spend.toPay > 0 ? F.toPay.replace("{amount}", money(a.spend.toPay)) : "",
            hook: "spent",
          },
          {
            label: a.commission === null ? F.afterExpenses : t.earnings.kept,
            value: money(kept ?? 0),
            negative: (kept ?? 0) < 0,
            sub: a.collected > 0 ? F.ofCollected.replace("{pct}", String(Math.round(((kept ?? 0) / a.collected) * 100))) : "",
            hook: "kept",
          },
        ]
      : [
          {
            label: F.averageInvoice,
            value: money(a.invoices > 0 ? a.invoiced / a.invoices : 0),
            sub: a.invoiced > 0 ? F.paidSoFar.replace("{pct}", String(Math.round((a.invoicedPaid / a.invoiced) * 100))) : "",
            hook: "average",
          },
        ]),
    {
      label: F.owed,
      value: money(a.owed.total),
      sub: F.owedNow.replace("{n}", String(a.owed.invoices)),
      hook: "owed",
    },
  ];

  const methodsTotal = a.methods.reduce((s, m) => s + m.amount, 0);
  const servicesMax = Math.max(0, ...a.services.map((s) => s.amount));
  const doctorsMax = Math.max(0, ...a.doctors.map((d) => d.amount));
  const agingMax = Math.max(0, ...a.owed.aging);
  const categoriesMax = Math.max(0, ...(a.spend?.categories ?? []).map((c) => c.total));
  const exportHref = `/api/c/${slug}/payments/export?from=${encodeURIComponent(period.from.toUTC().toISO()!)}&to=${encodeURIComponent(period.to.toUTC().toISO()!)}`;
  const thirdRow = (a.spend ? 1 : 0) + (a.services.length > 0 ? 1 : 0) + (a.doctors.length > 0 ? 1 : 0);

  return (
    /* A container (2026-12-02): the cards share rows when the page has the room, not when the screen does. */
    <div className="@container" data-finance-analytics data-report="money">
      <PageHeader title={R.tabs.money} sub={r.line} action={<ExportMenu href={exportHref} />} />
      <PeriodPicker basePath={r.basePath} current={period.key} menu={r.menu} />

      {/*
        Five figures when the spending is in sight, four when it is not. Five
        never leave one alone beside a gap: on a phone the first — what came
        in, the number the page is opened for — takes the whole row, and on a
        tablet the first two share a row and the other three the next.
      */}
      <div className={`mb-4 grid grid-cols-2 gap-3 ${tiles.length === 5 ? "@2xl:grid-cols-6 @5xl:grid-cols-5" : "@4xl:grid-cols-4"}`}>
        {tiles.map((tile, i) => (
          <Tile
            key={tile.hook}
            {...tile}
            className={
              tiles.length !== 5
                ? ""
                : i === 0
                  ? "col-span-2 @2xl:col-span-3 @5xl:col-span-1"
                  : i === 1
                    ? "@2xl:col-span-3 @5xl:col-span-1"
                    : "@2xl:col-span-2 @5xl:col-span-1"
            }
            words={r.tileWords}
          />
        ))}
      </div>

      <InsightList insights={insights} words={R} money={money} title={R.attentionHere} sub={R.attentionHereSub} max={3} />

      <div className="mb-4 grid gap-4 @4xl:grid-cols-3">
        <Card className={a.methods.length > 0 ? "@4xl:col-span-2" : "@4xl:col-span-3"}>
          <CardHeader title={F.trendTitle} sub={r.trendSub} />
          <div className="px-5 py-4">
            {a.collected > 0 ? (
              <AreaTrend data={trend(a.series)} label={`${F.trendTitle}, ${r.trendSub}`} locale={intl} currency={currency} />
            ) : (
              <Quiet>{F.nothingCollected}</Quiet>
            )}
          </div>
        </Card>

        {a.methods.length > 0 && (
          <Card>
            <CardHeader title={F.methodsTitle} />
            <ul className="divide-y divide-line">
              {a.methods.map((m) => (
                <Row
                  key={m.method}
                  name={(t.invoices.methods as Record<string, string>)[m.method] ?? m.method}
                  note={F.paymentsCount.replace("{n}", String(m.n))}
                  amount={money(m.amount)}
                  share={methodsTotal > 0 ? Math.round((m.amount / methodsTotal) * 100) : null}
                  value={m.amount}
                  max={a.methods[0].amount}
                />
              ))}
            </ul>
          </Card>
        )}
      </div>

      {a.spend && a.spend.total > 0 && (
        <div className="mb-4 grid gap-4 @4xl:grid-cols-3">
          <Card className="@4xl:col-span-2">
            <CardHeader title={F.spentTitle} sub={r.trendSub} />
            <div className="px-5 py-4">
              <ColumnChart data={trend(a.spend.series)} label={`${F.spentTitle}, ${r.trendSub}`} locale={intl} currency={currency} />
            </div>
          </Card>

          <Card>
            <CardHeader title={t.expenses.byCategory} />
            <ul className="divide-y divide-line">
              {a.spend.categories.slice(0, 8).map((c) => (
                <Row
                  key={c.categoryId ?? "none"}
                  name={(locale === "ar" ? c.nameAr || c.name : c.name || c.nameAr) || F.uncategorised}
                  amount={money(c.total)}
                  share={a.spend!.total > 0 ? Math.round((c.total / a.spend!.total) * 100) : null}
                  value={c.total}
                  max={categoriesMax}
                />
              ))}
            </ul>
          </Card>
        </div>
      )}

      <div className={`mb-4 grid items-start gap-4 @2xl:grid-cols-2 ${thirdRow === 3 ? "@4xl:grid-cols-3" : ""}`}>
        {a.spend && (
          <Card>
            <CardHeader title={t.earnings.whatTheClinicKept} />
            <dl className="px-5 py-4 text-sm" data-kept={kept ?? undefined}>
              <DefLine label={t.earnings.collected} value={money(a.collected)} />
              {(a.tax ?? 0) > 0 && <DefLine label={t.earnings.salesTax} value={`− ${money(a.tax ?? 0)}`} />}
              {a.commission !== null && <DefLine label={t.earnings.doctorsShare} value={`− ${money(a.commission)}`} />}
              <DefLine label={t.earnings.expenses} value={`− ${money(a.spend.total)}`} />
              <div className="mt-3 flex items-baseline justify-between gap-3 border-t border-line pt-3">
                <dt className="font-semibold text-ink-900">{a.commission === null ? F.afterExpenses : t.earnings.kept}</dt>
                <dd className={`font-display text-lg font-bold tnum ${(kept ?? 0) < 0 ? "text-danger" : "text-ink-900"}`}>{money(kept ?? 0)}</dd>
              </div>
            </dl>
            <p className="border-t border-line px-5 py-3 text-[0.75rem] leading-relaxed text-ink-500">
              {a.commission === null ? F.afterExpensesNote : t.earnings.keptNote}
            </p>
          </Card>
        )}

        {a.services.length > 0 && (
          <Card>
            <CardHeader title={F.servicesTitle} sub={F.servicesSub} />
            <ul className="divide-y divide-line">
              {a.services.map((s) => (
                <Row
                  key={s.key}
                  name={locale === "ar" ? s.nameAr || s.name : s.name}
                  note={`× ${Number.isInteger(s.qty) ? s.qty : s.qty.toFixed(2)}`}
                  amount={money(s.amount)}
                  value={s.amount}
                  max={servicesMax}
                />
              ))}
            </ul>
          </Card>
        )}

        {a.doctors.length > 0 && (
          <Card>
            <CardHeader title={F.doctorsTitle} sub={F.doctorsSub} />
            <ul className="divide-y divide-line">
              {a.doctors.map((d) => (
                <Row
                  key={d.id}
                  name={d.name}
                  note={F.invoicesCount.replace("{n}", String(d.invoices))}
                  amount={money(d.amount)}
                  value={d.amount}
                  max={doctorsMax}
                />
              ))}
            </ul>
          </Card>
        )}
      </div>

      {/* What is owed is today's fact, not the period's — said in the card, so the chips above are not read into it. */}
      <div className="grid items-start gap-4 @2xl:grid-cols-2">
        <Card className={a.owed.invoices === 0 ? "@2xl:col-span-2" : ""}>
          <CardHeader title={F.owed} sub={F.owedSub} />
          {a.owed.invoices === 0 ? (
            <div className="px-5 py-4">
              <Quiet>{F.nothingOwed}</Quiet>
            </div>
          ) : (
            <ul className="divide-y divide-line">
              {([F.aging.d30, F.aging.d60, F.aging.d90, F.aging.older] as string[]).map((label, i) => (
                <Row
                  key={i}
                  name={label}
                  amount={money(a.owed.aging[i])}
                  share={a.owed.total > 0 ? Math.round((a.owed.aging[i] / a.owed.total) * 100) : null}
                  value={a.owed.aging[i]}
                  max={agingMax}
                />
              ))}
            </ul>
          )}
        </Card>

        {a.owed.invoices > 0 && (
          <Card>
            <CardHeader
              title={F.whoOwes}
              action={
                /* The unpaid list is the clinic's; a partner doctor's own invoice list is still only their work. */
                ra.owes ? (
                  <Link href={`/c/${slug}/invoices?status=unpaid`} className={buttonClass({ variant: "ghost", size: "sm" })}>
                    {F.seeUnpaid}
                  </Link>
                ) : undefined
              }
            />
            {a.owed.patients.length === 0 ? (
              <div className="px-5 py-4">
                <Quiet>{F.nothingOwed}</Quiet>
              </div>
            ) : (
              <ul className="divide-y divide-line">
                {a.owed.patients.map((pt) => (
                  <li key={pt.id} className="flex items-center gap-3 px-5 py-3">
                    <span className="min-w-0 flex-1">
                      {ra.linkPatients ? (
                        <Link href={`/c/${slug}/patients/${pt.id}`} className="block truncate text-sm font-medium text-ink-900 hover:underline">
                          {pt.name}
                        </Link>
                      ) : (
                        <span className="block truncate text-sm font-medium text-ink-900">{pt.name}</span>
                      )}
                      <span className="block text-[0.75rem] text-ink-400">{F.invoicesCount.replace("{n}", String(pt.invoices))}</span>
                    </span>
                    <span className="shrink-0 text-sm font-semibold text-ink-900 tnum">{money(pt.owed)}</span>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        )}
      </div>
    </div>
  );
}
