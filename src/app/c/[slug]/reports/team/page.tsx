import Link from "next/link";
import { Card, CardHeader, PageHeader } from "@/components/ui/card";
import { RowBar } from "@/components/ui/chart";
import { buttonClass } from "@/components/ui/button-class";
import { ExportMenu } from "@/components/export-menu";
import { inClinic } from "@/lib/clinic-api";
import { openReport, minutesText } from "@/lib/reports/page";
import { teamReport } from "@/lib/reports/team";
import { loadInsights } from "@/lib/reports/insights";
import { MIN_SAMPLE } from "@/lib/reports/sql";
import { PeriodPicker } from "@/components/reports/period-picker";
import { InsightList } from "@/components/reports/insight-list";
import { Quiet } from "@/components/reports/bits";

/**
 * The team: each doctor side by side — the same figures for every one, so
 * the comparison is fair — and the desk's work. A card per doctor rather
 * than a wide table: the owner reads this on a phone as often as at a desk.
 */
export default async function TeamReport({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<{ p?: string }>;
}) {
  const { slug } = await params;
  const { p } = await searchParams;
  const r = await openReport(slug, "team", p);
  const { access, ra, t, period } = r;
  const R = t.reports;
  const T = R.team;

  const { x, insights } = await inClinic(access, async (c) => ({
    x: await teamReport(c, { clinicId: access.clinicId, tz: r.tz, period, money: ra.money }),
    insights: await loadInsights(c, access, ra, ["team"]),
  }));

  const maxAttended = Math.max(1, ...x.doctors.map((d) => d.attended));
  const seenAny = x.doctors.some((d) => d.booked > 0);

  return (
    <div className="@container" data-report="team">
      <PageHeader title={T.title} sub={r.line} action={<ExportMenu href={r.exportHref} />} />
      <PeriodPicker basePath={r.basePath} current={period.key} menu={r.menu} />

      <InsightList insights={insights} words={R} money={r.money} title={R.attentionHere} sub={R.attentionHereSub} max={3} />

      <div className="mb-2 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold text-ink-900">{T.doctors}</h2>
          <p className="text-[0.75rem] text-ink-500">{T.doctorsSub}</p>
        </div>
        {ra.shares && (
          <Link href={`/c/${slug}/earnings`} className={buttonClass({ variant: "ghost", size: "sm" })}>
            {T.earnings}
          </Link>
        )}
      </div>

      {!seenAny ? (
        <Card className="mb-4">
          <Quiet>{T.nothing}</Quiet>
        </Card>
      ) : (
        <div className="mb-4 grid gap-3 @2xl:grid-cols-2 @5xl:grid-cols-3" data-doctors={x.doctors.length}>
          {x.doctors.map((d) => {
            const missed = d.decided >= MIN_SAMPLE ? `${Math.round((d.noShows / d.decided) * 100)}%` : R.none;
            return (
              <Card key={d.id} className="p-4">
                <div data-doctor={d.id}>
                  <div className="flex items-baseline justify-between gap-2">
                    <span className="truncate text-sm font-semibold text-ink-900">{d.name}</span>
                    {!d.active && <span className="shrink-0 text-[0.75rem] text-ink-400">{T.inactive}</span>}
                  </div>
                  <div className="mt-3 flex items-baseline gap-2">
                    <span className="font-display text-[1.5rem] font-semibold leading-none text-ink-900 tnum">{r.count(d.attended)}</span>
                    <span className="text-[0.75rem] text-ink-500">
                      {T.attended} · {T.ofBooked.replace("{n}", r.count(d.booked))}
                    </span>
                  </div>
                  <div className="mt-2">
                    <RowBar value={d.attended} max={maxAttended} />
                  </div>
                  <dl className="mt-4 grid grid-cols-3 gap-x-3 gap-y-3 text-[0.75rem]">
                    <Fig label={T.missed} value={missed} />
                    <Fig label={T.patients} value={r.count(d.patients)} sub={T.newPatients.replace("{n}", r.count(d.newPatients))} />
                    <Fig label={T.inRoom} value={d.roomN >= MIN_SAMPLE ? minutesText(d.roomMin, R) : R.none} />
                    <Fig label={T.fill} value={d.fill === null ? R.none : `${d.fill}%`} />
                    <Fig label={T.treatments} value={r.count(d.treatments)} />
                    {d.produced !== null && <Fig label={T.produced} value={r.money(d.produced)} />}
                  </dl>
                </div>
              </Card>
            );
          })}
        </div>
      )}
      <p className="-mt-2 mb-6 text-[0.75rem] leading-relaxed text-ink-400">{T.fillNote}</p>

      {x.desk.length > 0 && (
        <Card>
          <CardHeader title={T.desk} sub={T.deskSub} />
          <ul className="divide-y divide-line" data-desk={x.desk.length}>
            {x.desk.map((p) => (
              <li key={p.id} className="flex flex-wrap items-center gap-x-4 gap-y-1 px-5 py-3 text-sm">
                <span className="min-w-0 flex-1 truncate font-medium text-ink-900">{p.name}</span>
                <span className="shrink-0 text-ink-500">
                  {T.bookings}: <span className="font-semibold text-ink-900 tnum">{r.count(p.bookings)}</span>
                </span>
                {p.payments !== null && (
                  <span className="shrink-0 text-ink-500">
                    {T.payments}: <span className="font-semibold text-ink-900 tnum">{r.count(p.payments)}</span>
                    {p.taken ? <span className="ms-1 text-ink-400 tnum">· {r.money(p.taken)}</span> : null}
                  </span>
                )}
              </li>
            ))}
          </ul>
        </Card>
      )}
    </div>
  );
}

function Fig({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="min-w-0">
      <dt className="truncate text-ink-500">{label}</dt>
      <dd className="mt-0.5 truncate text-sm font-semibold text-ink-900 tnum">{value}</dd>
      {sub && <dd className="truncate text-ink-400">{sub}</dd>}
    </div>
  );
}
