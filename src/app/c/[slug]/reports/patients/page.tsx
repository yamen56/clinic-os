import Link from "next/link";
import { Card, CardHeader, PageHeader } from "@/components/ui/card";
import { AreaTrend, RankedRow } from "@/components/ui/chart";
import { buttonClass } from "@/components/ui/button-class";
import { ExportMenu } from "@/components/export-menu";
import { inClinic } from "@/lib/clinic-api";
import { dueBackCount } from "@/lib/due-back";
import { openReport, pctText } from "@/lib/reports/page";
import { patientsReport } from "@/lib/reports/patients";
import { loadInsights } from "@/lib/reports/insights";
import { delta, toChartPoints } from "@/lib/reports/period";
import { PeriodPicker } from "@/components/reports/period-picker";
import { Tile, TileRow } from "@/components/reports/tile";
import { InsightList } from "@/components/reports/insight-list";
import { DefLine, Quiet, ShareBar } from "@/components/reports/bits";

/**
 * Patients: is the clinic growing, and keeping the people it has? Who is new
 * and where they heard of the clinic, who came back, who they are, who is
 * drifting away, and whether people come back when the doctor asks them to.
 */
export default async function PatientsReport({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<{ p?: string }>;
}) {
  const { slug } = await params;
  const { p } = await searchParams;
  const r = await openReport(slug, "patients", p);
  const { access, ra, t, period, intl } = r;
  const R = t.reports;
  const P = R.patients;

  const { x, dueNow, insights } = await inClinic(access, async (c) => ({
    x: await patientsReport(c, { clinicId: access.clinicId, tz: r.tz, period, money: ra.money }),
    dueNow: await dueBackCount(c, access.clinicId),
    insights: await loadInsights(c, access, ra, ["patients"]),
  }));

  const sourcesMax = Math.max(0, ...x.sources.map((s) => (ra.money ? (s.amount ?? 0) : s.n)));
  const sourcesTotal = x.sources.reduce((s, v) => s + v.n, 0);
  const agesTotal = x.ages.reduce((s, v) => s + v.n, 0);

  return (
    <div className="@container" data-report="patients">
      <PageHeader title={P.title} sub={r.line} action={<ExportMenu href={r.exportHref} />} />
      <PeriodPicker basePath={r.basePath} current={period.key} menu={r.menu} />

      <TileRow count={4}>
        <Tile
          hook="new"
          label={P.newFiles}
          value={r.count(x.newFiles)}
          delta={period.compare ? delta(x.newFiles, x.newFilesPrev) : null}
          sub={P.newFilesSub.replace("{n}", r.count(x.firstVisits))}
          words={r.tileWords}
        />
        <Tile
          hook="seen"
          label={P.seen}
          value={r.count(x.seen)}
          delta={period.compare ? delta(x.seen, x.seenPrev) : null}
          sub={P.seenSub}
          words={r.tileWords}
        />
        <Tile
          hook="returning"
          label={P.returning}
          value={r.count(x.returning)}
          sub={x.seen > 0 ? P.returningSub.replace("{pct}", String(Math.round((x.returning / x.seen) * 100))) : ""}
          words={r.tileWords}
        />
        <Tile
          hook="slipping"
          label={P.slipping}
          value={r.count(x.slipping)}
          sub={P.slippingSub.replace("{n}", r.count(x.slippingRecent))}
          words={r.tileWords}
        />
      </TileRow>
      <p className="-mt-2 mb-4 text-[0.75rem] text-ink-400">{P.slipping}: {P.slippingNote}</p>

      <InsightList insights={insights} words={R} money={r.money} title={R.attentionHere} sub={R.attentionHereSub} max={3} />

      <div className="mb-4 grid items-start gap-4 @4xl:grid-cols-5">
        <Card className="@4xl:col-span-3">
          <CardHeader title={P.trend} sub={r.trendSub} />
          <div className="px-5 py-4">
            {x.newFiles > 0 ? (
              <AreaTrend data={toChartPoints(x.series, period, intl)} label={`${P.trend}, ${r.trendSub}`} locale={intl} />
            ) : (
              <Quiet>{P.nothingNew}</Quiet>
            )}
          </div>
        </Card>

        {/* Where patients come from (0128), moved here from the money page. Until the desk asks, the card says how to start. */}
        <Card className="@4xl:col-span-2">
          <CardHeader title={t.referral.analyticsTitle} sub={ra.money ? t.referral.analyticsSub : undefined} />
          {!x.anyAsked || x.sources.length === 0 ? (
            <div className="px-5 py-4" data-referral-analytics="empty">
              <Quiet>{x.anyAsked ? R.none : t.referral.analyticsEmpty}</Quiet>
            </div>
          ) : (
            <ul className="divide-y divide-line" data-referral-analytics={x.sources.length}>
              {x.sources.map((s) => (
                <RankedRow
                  key={s.key || "none"}
                  name={s.key ? ((t.referral.sources as Record<string, string>)[s.key] ?? s.key) : t.referral.notRecorded}
                  note={t.referral.newPatients.replace("{n}", String(s.n))}
                  amount={ra.money ? r.money(s.amount ?? 0) : r.count(s.n)}
                  share={ra.money ? null : sourcesTotal > 0 ? Math.round((s.n / sourcesTotal) * 100) : null}
                  value={ra.money ? (s.amount ?? 0) : s.n}
                  max={sourcesMax}
                />
              ))}
            </ul>
          )}
        </Card>
      </div>

      <div className="mb-4 grid items-start gap-4 @2xl:grid-cols-2">
        {x.seen > 0 && (
          <Card>
            <CardHeader title={P.who} sub={P.whoSub} />
            <div className="border-b border-line px-5 pt-3 text-[0.75rem] font-medium text-ink-500">{P.sex}</div>
            <div className="@container">
              <ShareBar
                parts={x.genders.map((g) => ({
                  key: g.key,
                  label: (P.genders as Record<string, string>)[g.key] ?? g.key,
                  n: g.n,
                }))}
              />
            </div>
            <div className="border-t border-line px-5 pt-3 text-[0.75rem] font-medium text-ink-500">{P.age}</div>
            <ul className="divide-y divide-line">
              {x.ages.map((g) => (
                <RankedRow
                  key={g.key}
                  name={(P.ages as Record<string, string>)[g.key] ?? g.key}
                  amount={r.count(g.n)}
                  share={agesTotal > 0 ? Math.round((g.n / agesTotal) * 100) : null}
                  value={g.n}
                  max={Math.max(...x.ages.map((v) => v.n))}
                />
              ))}
            </ul>
          </Card>
        )}

        <Card>
          <CardHeader
            title={P.recalls}
            sub={P.recallsSub}
            action={
              ra.linkCalendar && dueNow > 0 ? (
                <Link href={`/c/${slug}/calendar?tab=waitlist`} className={buttonClass({ variant: "ghost", size: "sm" })}>
                  {P.recallsOpen}
                </Link>
              ) : undefined
            }
          />
          {x.recalls.due === 0 && dueNow === 0 ? (
            <div className="px-5">
              <Quiet>{P.recallsEmpty}</Quiet>
            </div>
          ) : (
            <dl className="px-5 py-3 text-sm" data-recalls={x.recalls.due}>
              <DefLine label={P.recallsDue} value={r.count(x.recalls.due)} />
              <DefLine label={P.recallsKept} value={`${r.count(x.recalls.kept)} · ${pctText(x.recalls.kept, x.recalls.due, R.none)}`} />
              <DefLine label={P.recallsNow} value={r.count(dueNow)} strong />
            </dl>
          )}
        </Card>
      </div>
    </div>
  );
}
