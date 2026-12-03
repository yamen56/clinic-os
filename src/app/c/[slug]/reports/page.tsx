import { PageHeader } from "@/components/ui/card";
import { inClinic } from "@/lib/clinic-api";
import { openReport } from "@/lib/reports/page";
import { headlines, type Headline } from "@/lib/reports/overview";
import { loadInsights } from "@/lib/reports/insights";
import { delta } from "@/lib/reports/period";
import { reportHref } from "@/lib/reports/tabs";
import { PeriodPicker } from "@/components/reports/period-picker";
import { InsightList } from "@/components/reports/insight-list";
import { AreaCard } from "@/components/reports/area-card";

/**
 * The Overview: what needs attention now, then one card per report.
 *
 * It opens on the question an owner actually has — "is anything wrong?" —
 * and answers it in sentences with a button each, before any figure. The
 * cards under it are the period's one number per area and a way in. Only for
 * somebody who can read two or more areas; anybody else opens on their one
 * report (lib/reports/tabs).
 */
export default async function ReportsOverview({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<{ p?: string }>;
}) {
  const { slug } = await params;
  const { p } = await searchParams;
  const r = await openReport(slug, "overview", p);
  const { access, ra, t, period } = r;
  const R = t.reports;
  const O = R.overview;

  const { insights, cards } = await inClinic(access, async (c) => ({
    insights: await loadInsights(c, access, ra),
    cards: await headlines(c, { clinicId: access.clinicId, tz: r.tz, period, ra }),
  }));

  const card = (h: Headline) => {
    const words = O.cards[h.tab as keyof typeof O.cards];
    if (!words) return null;
    const sub =
      h.tab === "team"
        ? h.vars
          ? // A name in the other script is isolated, so "Busiest: د. لينا · 44 visits" keeps its order.
          O.cards.team.sub.replace("{name}", `⁨${String(h.vars.name)}⁩`).replace("{n}", String(h.vars.n))
          : O.cards.team.subNone
        : words.sub.replace("{pct}", String(h.vars?.pct ?? 0));
    return (
      <AreaCard
        key={h.tab}
        hook={h.tab}
        href={reportHref(slug, h.tab, period.key)}
        label={words.label}
        value={h.money ? r.money(h.value) : r.count(h.value)}
        sub={sub}
        delta={h.prev === null ? null : delta(h.value, h.prev)}
        series={h.series}
      />
    );
  };

  return (
    <div className="@container" data-reports-overview>
      <PageHeader title={O.title} sub={r.line} />

      <InsightList
        insights={insights}
        words={R}
        money={r.money}
        title={O.attention}
        sub={O.attentionSub}
        empty={O.allClear}
      />

      <h2 className="mb-3 mt-6 text-[0.8125rem] font-semibold text-ink-500">{O.areas}</h2>
      <PeriodPicker basePath={r.basePath} current={period.key} menu={r.menu} />
      <div className="grid grid-cols-2 gap-3 @3xl:grid-cols-3">{cards.map(card)}</div>
    </div>
  );
}
