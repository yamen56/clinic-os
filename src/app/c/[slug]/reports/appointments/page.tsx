import { DateTime } from "luxon";
import { Card, CardHeader, PageHeader } from "@/components/ui/card";
import { AreaTrend, RankedRow } from "@/components/ui/chart";
import { ExportMenu } from "@/components/export-menu";
import { inClinic } from "@/lib/clinic-api";
import { openReport, minutesText, pctText } from "@/lib/reports/page";
import { appointmentsReport } from "@/lib/reports/appointments";
import { loadInsights } from "@/lib/reports/insights";
import { delta, pointsDelta, rate, toChartPoints } from "@/lib/reports/period";
import { MIN_SAMPLE } from "@/lib/reports/sql";
import { PeriodPicker } from "@/components/reports/period-picker";
import { Tile, TileRow } from "@/components/reports/tile";
import { InsightList } from "@/components/reports/insight-list";
import { Heatmap } from "@/components/reports/heatmap";
import { Footnote, Quiet, ShareBar, Stat } from "@/components/reports/bits";

/**
 * Appointments: is the diary working? Who came, who did not, who cancelled
 * and why, when the clinic is busy, where the bookings come from, and how
 * long people wait once they are here.
 */
export default async function AppointmentsReport({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<{ p?: string }>;
}) {
  const { slug } = await params;
  const { p } = await searchParams;
  const r = await openReport(slug, "appointments", p);
  const { access, ra, t, period, intl } = r;
  const R = t.reports;
  const A = R.appointments;

  const { a, insights } = await inClinic(access, async (c) => ({
    a: await appointmentsReport(c, { clinicId: access.clinicId, tz: r.tz, period }),
    insights: await loadInsights(c, access, ra, ["appointments"]),
  }));

  const noShowRate = rate(a.noShows, a.decided);
  const noShowRatePrev = rate(a.noShowsPrev, a.decidedPrev, MIN_SAMPLE);
  const cancelRate = rate(a.cancelled, a.all);
  const cancelRatePrev = rate(a.cancelledPrev, a.allPrev, MIN_SAMPLE);

  /* Day names Sunday first, in the reader's language; the Jordanian week starts on Saturday. */
  const sunday = DateTime.fromISO("2026-11-29").setLocale(intl);
  const dayNames = Array.from({ length: 7 }, (_, i) => sunday.plus({ days: i }).toFormat("ccc"));
  const dayLong = Array.from({ length: 7 }, (_, i) => sunday.plus({ days: i }).toFormat("cccc"));
  const hourLabel = (h: number) => DateTime.fromObject({ hour: h }).setLocale(intl).toFormat("h a");
  let peak = { d: 0, h: 0, n: 0 };
  a.heat.forEach((row, d) => row.forEach((n, h) => (n > peak.n ? (peak = { d, h, n }) : null)));

  const empty = a.all === 0;

  return (
    <div className="@container" data-report="appointments">
      <PageHeader title={A.title} sub={r.line} action={<ExportMenu href={r.exportHref} />} />
      <PeriodPicker basePath={r.basePath} current={period.key} menu={r.menu} />

      <TileRow count={4}>
        <Tile
          hook="booked"
          label={A.booked}
          value={r.count(a.booked)}
          delta={period.compare ? delta(a.booked, a.bookedPrev) : null}
          sub={A.bookedSub.replace("{n}", r.count(a.cancelled))}
          words={r.tileWords}
        />
        <Tile
          hook="attended"
          label={A.attended}
          value={r.count(a.attended)}
          delta={period.compare ? delta(a.attended, a.attendedPrev) : null}
          sub={a.decided > 0 ? A.attendedSub.replace("{pct}", String(Math.round((a.attended / a.decided) * 100))) : ""}
          words={r.tileWords}
        />
        <Tile
          hook="no-shows"
          label={A.noShows}
          value={noShowRate === null ? R.none : `${Math.round(noShowRate)}%`}
          delta={period.compare ? pointsDelta(noShowRate, noShowRatePrev) : null}
          unit="pts"
          upIsGood={false}
          sub={A.noShowsSub.replace("{n}", r.count(a.noShows))}
          words={r.tileWords}
        />
        <Tile
          hook="cancelled"
          label={A.cancelled}
          value={cancelRate === null ? R.none : `${Math.round(cancelRate)}%`}
          delta={period.compare ? pointsDelta(cancelRate, cancelRatePrev) : null}
          unit="pts"
          upIsGood={false}
          sub={A.cancelledSub.replace("{n}", r.count(a.cancelled))}
          words={r.tileWords}
        />
      </TileRow>

      <InsightList insights={insights} words={R} money={r.money} title={R.attentionHere} sub={R.attentionHereSub} max={3} />

      {empty ? (
        <Card>
          <Quiet>{A.nothing}</Quiet>
        </Card>
      ) : (
        <>
          <div className="mb-4 grid items-start gap-4 @4xl:grid-cols-5">
            <Card className="@4xl:col-span-3">
              <CardHeader title={A.trend} sub={r.trendSub} />
              <div className="px-5 py-4">
                <AreaTrend data={toChartPoints(a.series, period, intl)} label={`${A.trend}, ${r.trendSub}`} locale={intl} />
              </div>
            </Card>
            <div className="grid gap-4 @4xl:col-span-2">
              <Card>
                <CardHeader title={A.sources} />
                <div className="@container">
                  <ShareBar
                    parts={a.sources.map((s) => ({
                      key: s.key,
                      label: (A.sourceNames as Record<string, string>)[s.key] ?? s.key,
                      n: s.n,
                    }))}
                  />
                </div>
              </Card>
              <Card>
                <CardHeader title={A.lead} />
                <ul className="divide-y divide-line">
                  {a.lead.map((l) => (
                    <RankedRow
                      key={l.key}
                      name={(A.leadNames as Record<string, string>)[l.key] ?? l.key}
                      amount={r.count(l.n)}
                      share={Math.round((l.n / Math.max(1, a.lead.reduce((s, x) => s + x.n, 0))) * 100)}
                      value={l.n}
                      max={Math.max(...a.lead.map((x) => x.n))}
                    />
                  ))}
                </ul>
              </Card>
            </div>
          </div>

          <div className="mb-4 grid items-start gap-4 @4xl:grid-cols-5">
            <Card className="@4xl:col-span-3">
              <CardHeader title={A.busy} sub={A.busySub} />
              <Heatmap
                heat={a.heat}
                dayNames={dayNames}
                hourLabel={hourLabel}
                weekStart={6}
                peakLine={A.peak
                  .replace("{day}", dayLong[peak.d])
                  .replace("{hour}", hourLabel(peak.h))
                  .replace("{n}", r.count(peak.n))}
              />
            </Card>

            <div className="grid gap-4 @4xl:col-span-2">
              <div id="board" className="scroll-mt-24">
                <Card>
                  <CardHeader title={A.board} sub={A.boardSub} />
                  {a.board.waitN >= MIN_SAMPLE || a.board.roomN >= MIN_SAMPLE ? (
                    <div className="grid grid-cols-3 gap-3 px-5 py-4" data-board-figures>
                      <Stat
                        hook="wait"
                        label={A.waited}
                        value={a.board.waitN >= MIN_SAMPLE ? minutesText(a.board.waitMin, R) : R.none}
                        sub={A.middle}
                      />
                      <Stat
                        hook="room"
                        label={A.inRoom}
                        value={a.board.roomN >= MIN_SAMPLE ? minutesText(a.board.roomMin, R) : R.none}
                        sub={A.middle}
                      />
                      <Stat
                        hook="late"
                        label={A.lateStarts}
                        value={a.board.onTimeArrivals >= MIN_SAMPLE ? pctText(a.board.lateStarts, a.board.onTimeArrivals) : R.none}
                        sub={A.lateStartsSub}
                      />
                    </div>
                  ) : (
                    <div className="px-5">
                      <Quiet>{A.boardEmpty}</Quiet>
                    </div>
                  )}
                </Card>
              </div>

              {a.cancelled > 0 && (
                <Card>
                  <CardHeader title={A.cancels} />
                  <div className="@container">
                    <ShareBar
                      parts={a.cancelledBy.map((s) => ({
                        key: s.key || "none",
                        label: (A.cancelNames as Record<string, string>)[s.key] ?? s.key,
                        n: s.n,
                      }))}
                    />
                  </div>
                  {a.reasons.length > 0 && (
                    <div className="border-t border-line px-5 py-3">
                      <div className="mb-2 text-[0.75rem] font-medium text-ink-500">{A.reasons}</div>
                      <ul className="space-y-1.5 text-[0.8125rem]">
                        {a.reasons.map((x) => (
                          <li key={x.label} className="flex items-baseline justify-between gap-3">
                            <span className="min-w-0 truncate text-ink-700">{x.label}</span>
                            <span className="shrink-0 font-semibold text-ink-900 tnum">{r.count(x.n)}</span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                  <Footnote>{A.cancelsNote}</Footnote>
                </Card>
              )}
            </div>
          </div>
        </>
      )}
    </div>
  );
}
