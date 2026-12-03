import { Card, CardHeader, PageHeader } from "@/components/ui/card";
import { RankedRow } from "@/components/ui/chart";
import { ExportMenu } from "@/components/export-menu";
import { inClinic } from "@/lib/clinic-api";
import { fmtDate } from "@/lib/dates";
import { openReport } from "@/lib/reports/page";
import { treatmentsReport } from "@/lib/reports/treatments";
import { loadInsights } from "@/lib/reports/insights";
import { delta } from "@/lib/reports/period";
import { PeriodPicker } from "@/components/reports/period-picker";
import { Tile, TileRow } from "@/components/reports/tile";
import { InsightList } from "@/components/reports/insight-list";
import { DefLine, Footnote, LinkRow, Quiet, Stat } from "@/components/reports/bits";

const SHOWN = 10;

/**
 * Treatments: what the clinic did, what it planned and has not booked, and
 * what it did and has not billed — the two lists here are work already won
 * and money already earned, waiting on a call or an invoice. Then the labs
 * and the paperwork.
 */
export default async function TreatmentsReport({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<{ p?: string }>;
}) {
  const { slug } = await params;
  const { p } = await searchParams;
  const r = await openReport(slug, "treatments", p);
  const { access, ra, t, period, locale } = r;
  const R = t.reports;
  const T = R.treatments;

  const { x, insights } = await inClinic(access, async (c) => ({
    x: await treatmentsReport(c, {
      clinicId: access.clinicId,
      tz: r.tz,
      period,
      dental: ra.modules.dental,
      documents: ra.modules.documents,
    }),
    insights: await loadInsights(c, access, ra, ["treatments"]),
  }));

  const worth = (n: number) => (ra.money ? T.worth.replace("{amount}", r.money(n)) : "");
  const patientHref = (id: string) => (ra.linkPatients ? `/c/${slug}/patients/${id}` : null);
  const name = (en: string, ar: string | null) => (locale === "ar" ? ar || en : en || ar || "");
  const topMax = Math.max(0, ...x.top.map((v) => v.n));
  const notBookedPatients = new Set(x.notBooked.map((v) => v.patientId)).size;

  return (
    <div className="@container" data-report="treatments">
      <PageHeader title={T.title} sub={r.line} action={<ExportMenu href={r.exportHref} />} />
      <PeriodPicker basePath={r.basePath} current={period.key} menu={r.menu} />

      <TileRow count={4}>
        <Tile
          hook="done"
          label={T.done}
          value={r.count(x.done)}
          delta={period.compare ? delta(x.done, x.donePrev) : null}
          sub={worth(x.doneValue) || T.doneSub}
          words={r.tileWords}
        />
        <Tile hook="planned" label={T.planned} value={r.count(x.planned)} sub={worth(x.plannedValue) || T.plannedSub} words={r.tileWords} />
        <Tile
          hook="not-booked"
          label={T.notBooked}
          value={r.count(x.notBooked.length)}
          sub={worth(x.notBookedValue) || T.notBookedSub.replace("{n}", r.count(notBookedPatients))}
          words={r.tileWords}
        />
        <Tile
          hook="unbilled"
          label={T.unbilled}
          value={r.count(x.unbilled.count)}
          sub={worth(x.unbilled.value) || T.unbilledSub.replace("{n}", r.count(x.unbilled.patients))}
          words={r.tileWords}
        />
      </TileRow>

      <InsightList insights={insights} words={R} money={r.money} title={R.attentionHere} sub={R.attentionHereSub} max={3} />

      <div className="mb-4 grid items-start gap-4 @4xl:grid-cols-2">
        <Card>
          <CardHeader title={T.top} sub={T.topSub} />
          {x.top.length === 0 ? (
            <div className="px-5">
              <Quiet>{T.nothing}</Quiet>
            </div>
          ) : (
            <ul className="divide-y divide-line" data-top-treatments={x.top.length}>
              {x.top.map((v) => (
                <RankedRow
                  key={v.key}
                  name={name(v.label, v.labelAr)}
                  note={ra.money && v.value > 0 ? r.money(v.value) : undefined}
                  amount={`× ${r.count(v.n)}`}
                  value={v.n}
                  max={topMax}
                />
              ))}
            </ul>
          )}
        </Card>

        <div id="planned" className="scroll-mt-24">
          <Card>
            <CardHeader title={T.notBookedTitle} sub={T.notBookedHelp} />
            {x.notBooked.length === 0 ? (
              <div className="px-5">
                <Quiet>{R.none}</Quiet>
              </div>
            ) : (
              <>
                <ul className="divide-y divide-line" data-not-booked={x.notBooked.length}>
                  {x.notBooked.slice(0, SHOWN).map((v) => (
                    <LinkRow
                      key={v.id}
                      href={patientHref(v.patientId)}
                      title={v.name}
                      note={`${name(v.label, v.labelAr)} · ${T.plannedOn.replace("{date}", fmtDate(v.plannedAt, r.tz, locale))}`}
                      value={ra.money ? (v.unpriced && v.value === 0 ? T.unpriced : r.money(v.value)) : undefined}
                    />
                  ))}
                </ul>
                {x.notBooked.length > SHOWN && <Footnote>{R.andMore.replace("{n}", r.count(x.notBooked.length - SHOWN))}</Footnote>}
              </>
            )}
          </Card>
        </div>
      </div>

      <div className="mb-4 grid items-start gap-4 @4xl:grid-cols-2">
        <div id="unbilled" className="scroll-mt-24">
          <Card>
            <CardHeader title={T.unbilledTitle} sub={T.unbilledHelp} />
            {x.unbilled.rows.length === 0 ? (
              <div className="px-5">
                <Quiet>{R.none}</Quiet>
              </div>
            ) : (
              <>
                <ul className="divide-y divide-line" data-unbilled={x.unbilled.count}>
                  {x.unbilled.rows.slice(0, SHOWN).map((v) => (
                    <LinkRow
                      key={v.patientId}
                      href={patientHref(v.patientId)}
                      title={v.name}
                      note={T.treatmentsN.replace("{n}", r.count(v.count))}
                      value={ra.money ? (v.unpriced && v.value === 0 ? T.unpriced : r.money(v.value)) : undefined}
                    />
                  ))}
                </ul>
                {x.unbilled.patients > SHOWN && <Footnote>{R.andMore.replace("{n}", r.count(x.unbilled.patients - SHOWN))}</Footnote>}
              </>
            )}
          </Card>
        </div>

        <div className="grid gap-4">
          {x.labs && (x.labs.sent > 0 || x.labs.late > 0 || x.labs.received > 0) && (
            <div id="labs" className="scroll-mt-24">
              <Card>
                <CardHeader title={T.labs} />
                <div className="grid grid-cols-2 gap-3 px-5 py-4 @md:grid-cols-4" data-labs>
                  <Stat label={T.labsSent} value={r.count(x.labs.sent)} />
                  <Stat label={T.labsBack} value={r.count(x.labs.received)} />
                  <Stat
                    label={T.labsTurnaround}
                    value={x.labs.turnaround !== null && x.labs.turnaroundN >= 3 ? T.labsDays.replace("{n}", String(Math.round(x.labs.turnaround))) : R.none}
                  />
                  <Stat label={T.labsLate} value={r.count(x.labs.late)} />
                </div>
                {x.labs.byLab.length > 1 && (
                  <ul className="divide-y divide-line border-t border-line">
                    {x.labs.byLab.map((l) => (
                      <LinkRow
                        key={l.name}
                        href={null}
                        title={l.name || R.none}
                        note={[
                          `${T.labsSent}: ${r.count(l.sent)}`,
                          l.turnaround !== null ? `${T.labsTurnaround}: ${Math.round(l.turnaround)}` : null,
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                        value={l.late > 0 ? `${T.labsLate}: ${r.count(l.late)}` : undefined}
                      />
                    ))}
                  </ul>
                )}
              </Card>
            </div>
          )}

          <Card>
            <CardHeader title={T.paperwork} />
            <dl className="px-5 py-3 text-sm" data-paperwork>
              <DefLine label={T.prescriptions} value={r.count(x.paperwork.prescriptions)} />
              {x.paperwork.letters.map((l) => (
                <DefLine key={l.key} label={(T.letters as Record<string, string>)[l.key] ?? l.key} value={r.count(l.n)} />
              ))}
              {x.paperwork.consentsSigned !== null && <DefLine label={T.consentsSigned} value={r.count(x.paperwork.consentsSigned)} />}
              {x.paperwork.consentsExpired !== null && x.paperwork.consentsExpired > 0 && (
                <DefLine label={T.consentsExpired} value={r.count(x.paperwork.consentsExpired)} />
              )}
              {x.paperwork.consentsWaiting !== null && <DefLine label={T.consentsWaiting} value={r.count(x.paperwork.consentsWaiting)} strong />}
            </dl>
          </Card>
        </div>
      </div>
    </div>
  );
}
