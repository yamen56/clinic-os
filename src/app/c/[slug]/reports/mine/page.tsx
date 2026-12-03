import Link from "next/link";
import { DateTime } from "luxon";
import { Card, CardHeader, PageHeader } from "@/components/ui/card";
import { AreaTrend, RankedRow } from "@/components/ui/chart";
import { buttonClass } from "@/components/ui/button-class";
import { ExportMenu } from "@/components/export-menu";
import { can } from "@/lib/auth";
import { inClinic } from "@/lib/clinic-api";
import { fmtDate } from "@/lib/dates";
import { openReport, minutesText } from "@/lib/reports/page";
import { appointmentsReport } from "@/lib/reports/appointments";
import { patientsReport } from "@/lib/reports/patients";
import { treatmentsReport } from "@/lib/reports/treatments";
import { diaryFill, fillPct } from "@/lib/reports/diary";
import { bounds, delta, pointsDelta, rate, toChartPoints } from "@/lib/reports/period";
import { MIN_SAMPLE } from "@/lib/reports/sql";
import { PeriodPicker } from "@/components/reports/period-picker";
import { Tile, TileRow } from "@/components/reports/tile";
import { Footnote, LinkRow, Quiet, Stat } from "@/components/reports/bits";

const SHOWN = 10;

/**
 * My work: a doctor's own figures, and nobody else's (Yamen, 2026-12-03:
 * "every doctor gets a personal report limited to them").
 *
 * Every query is narrowed to this member's own id from their session
 * (`ra.me`) — never anything from the request — so the page cannot be made to
 * show a colleague. No money: what a doctor earned is Earnings, linked when
 * they hold it; the clinic's takings are the Money report, which an owner
 * ticks for a partner separately.
 */
export default async function MyWork({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<{ p?: string }>;
}) {
  const { slug } = await params;
  const { p } = await searchParams;
  const r = await openReport(slug, "mine", p);
  const { access, ra, t, period, intl, locale, tz } = r;
  const R = t.reports;
  const Mi = R.mine;
  const A = R.appointments;
  const me = ra.me!;
  const b = bounds(period);
  const today = DateTime.now().setZone(tz).startOf("day");

  const { a, pt, tr, fill, ahead } = await inClinic(access, async (c) => {
    const args = { clinicId: access.clinicId, tz, period, doctorId: me };
    return {
      a: await appointmentsReport(c, args),
      pt: await patientsReport(c, { ...args, money: false }),
      tr: await treatmentsReport(c, { ...args, dental: false, documents: false }),
      fill: (await diaryFill(c, { clinicId: access.clinicId, tz, fromDay: b.fromDay, toDay: b.toDay, memberIds: [me] })).get(me),
      ahead: (
        await diaryFill(c, {
          clinicId: access.clinicId,
          tz,
          fromDay: today.toISODate()!,
          toDay: today.plus({ days: 14 }).toISODate()!,
          memberIds: [me],
        })
      ).get(me),
    };
  });

  const noShowRate = rate(a.noShows, a.decided);
  const noShowRatePrev = rate(a.noShowsPrev, a.decidedPrev, MIN_SAMPLE);
  const fillNow = fillPct(fill);
  const fillAhead = fillPct(ahead, 5);
  const patientHref = (id: string) => (ra.linkPatients ? `/c/${slug}/patients/${id}` : null);
  const name = (en: string, ar: string | null) => (locale === "ar" ? ar || en : en || ar || "");
  const topMax = Math.max(0, ...tr.top.map((v) => v.n));

  return (
    <div className="@container" data-report="mine">
      <PageHeader
        title={Mi.title}
        sub={r.line}
        action={
          <div className="flex flex-wrap gap-2">
            {can(access, "earnings") && (
              <Link href={`/c/${slug}/earnings`} className={buttonClass({ variant: "outline" })}>
                {Mi.earnings}
              </Link>
            )}
            <ExportMenu href={r.exportHref} />
          </div>
        }
      />
      <PeriodPicker basePath={r.basePath} current={period.key} menu={r.menu} />

      <TileRow count={4}>
        <Tile
          hook="my-visits"
          label={Mi.visits}
          value={r.count(a.attended)}
          delta={period.compare ? delta(a.attended, a.attendedPrev) : null}
          sub={T(A.bookedSub, a.cancelled, r.count)}
          words={r.tileWords}
        />
        <Tile
          hook="my-no-shows"
          label={A.noShows}
          value={noShowRate === null ? R.none : `${Math.round(noShowRate)}%`}
          delta={period.compare ? pointsDelta(noShowRate, noShowRatePrev) : null}
          unit="pts"
          upIsGood={false}
          sub={T(A.noShowsSub, a.noShows, r.count)}
          words={r.tileWords}
        />
        <Tile
          hook="my-patients"
          label={Mi.patients}
          value={r.count(pt.seen)}
          delta={period.compare ? delta(pt.seen, pt.seenPrev) : null}
          sub={T(R.patients.newToYou, pt.firstVisits, r.count)}
          words={r.tileWords}
        />
        <Tile
          hook="my-diary"
          label={Mi.fill}
          value={fillNow === null ? R.none : `${fillNow}%`}
          sub={fillAhead === null ? Mi.fillSubNone : Mi.fillSub.replace("{pct}", String(fillAhead))}
          words={r.tileWords}
        />
      </TileRow>

      <div className="mb-4 grid items-start gap-4 @4xl:grid-cols-5">
        <Card className="@4xl:col-span-3">
          <CardHeader title={A.trend} sub={r.trendSub} />
          <div className="px-5 py-4">
            {a.attended > 0 ? (
              <AreaTrend data={toChartPoints(a.series, period, intl)} label={`${A.trend}, ${r.trendSub}`} locale={intl} />
            ) : (
              <Quiet>{A.nothing}</Quiet>
            )}
          </div>
        </Card>
        <Card className="@4xl:col-span-2">
          <CardHeader title={A.board} sub={A.boardSub} />
          {a.board.waitN >= MIN_SAMPLE || a.board.roomN >= MIN_SAMPLE ? (
            <div className="grid grid-cols-2 gap-3 px-5 py-4">
              <Stat label={A.waited} value={a.board.waitN >= MIN_SAMPLE ? minutesText(a.board.waitMin, R) : R.none} sub={A.middle} />
              <Stat label={A.inRoom} value={a.board.roomN >= MIN_SAMPLE ? minutesText(a.board.roomMin, R) : R.none} sub={A.middle} />
            </div>
          ) : (
            <div className="px-5">
              <Quiet>{A.boardEmpty}</Quiet>
            </div>
          )}
        </Card>
      </div>

      <div className="grid items-start gap-4 @4xl:grid-cols-2">
        <Card>
          <CardHeader title={Mi.plannedTitle} sub={R.treatments.notBookedHelp} />
          {tr.notBooked.length === 0 ? (
            <div className="px-5">
              <Quiet>{R.none}</Quiet>
            </div>
          ) : (
            <>
              <ul className="divide-y divide-line" data-my-planned={tr.notBooked.length}>
                {tr.notBooked.slice(0, SHOWN).map((v) => (
                  <LinkRow
                    key={v.id}
                    href={patientHref(v.patientId)}
                    title={v.name}
                    note={`${name(v.label, v.labelAr)} · ${R.treatments.plannedOn.replace("{date}", fmtDate(v.plannedAt, tz, locale))}`}
                  />
                ))}
              </ul>
              {tr.notBooked.length > SHOWN && <Footnote>{R.andMore.replace("{n}", r.count(tr.notBooked.length - SHOWN))}</Footnote>}
            </>
          )}
        </Card>

        <Card>
          <CardHeader title={Mi.top} sub={R.treatments.topSub} />
          {tr.top.length === 0 ? (
            <div className="px-5">
              <Quiet>{R.treatments.nothing}</Quiet>
            </div>
          ) : (
            <ul className="divide-y divide-line">
              {tr.top.map((v) => (
                <RankedRow key={v.key} name={name(v.label, v.labelAr)} amount={`× ${r.count(v.n)}`} value={v.n} max={topMax} />
              ))}
            </ul>
          )}
          {tr.unbilled.count > 0 && (
            <Footnote>
              {R.treatments.unbilled}: {r.count(tr.unbilled.count)}
            </Footnote>
          )}
        </Card>
      </div>
    </div>
  );
}

/** "{n}" filled with a formatted count. */
function T(s: string, n: number, count: (n: number) => string): string {
  return s.replace("{n}", count(n));
}
