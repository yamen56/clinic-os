import Link from "next/link";
import { Card, CardHeader, PageHeader } from "@/components/ui/card";
import { RankedRow } from "@/components/ui/chart";
import { buttonClass } from "@/components/ui/button-class";
import { ExportMenu } from "@/components/export-menu";
import { can } from "@/lib/auth";
import { inClinic } from "@/lib/clinic-api";
import { openReport, minutesText, pctText } from "@/lib/reports/page";
import { messagesReport } from "@/lib/reports/messages";
import { loadInsights } from "@/lib/reports/insights";
import { delta } from "@/lib/reports/period";
import { PeriodPicker } from "@/components/reports/period-picker";
import { Tile, TileRow } from "@/components/reports/tile";
import { InsightList } from "@/components/reports/insight-list";
import { DefLine, Footnote, LinkRow, Quiet, ShareBar, Stat } from "@/components/reports/bits";

/**
 * Messages: is WhatsApp doing its job? What went out and arrived, why the
 * failures failed, how quickly patients get an answer, whether reminders
 * line up with fewer missed visits, and how the automations and campaigns ran.
 */
export default async function MessagesReport({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<{ p?: string }>;
}) {
  const { slug } = await params;
  const { p } = await searchParams;
  const r = await openReport(slug, "messages", p);
  const { access, ra, t, period } = r;
  const R = t.reports;
  const M = R.messages;

  const { x, insights } = await inClinic(access, async (c) => ({
    x: await messagesReport(c, {
      clinicId: access.clinicId,
      tz: r.tz,
      period,
      automations: ra.modules.automations,
      campaigns: ra.modules.campaigns,
      ai: ra.modules.ai,
    }),
    insights: await loadInsights(c, access, ra, ["messages"]),
  }));

  const all = x.sent + x.failed;
  const failMax = Math.max(0, ...x.failures.map((f) => f.n));
  const missedPct = (s: { n: number; noShows: number }) =>
    M.missedOf.replace("{pct}", String(Math.round((s.noShows / Math.max(1, s.n)) * 100))).replace("{n}", r.count(s.n));
  const canInbox = can(access, "conversations");
  const canAutomations = can(access, "automations");
  const canCampaigns = can(access, "campaigns");

  return (
    <div className="@container" data-report="messages">
      <PageHeader title={M.title} sub={r.line} action={<ExportMenu href={r.exportHref} />} />
      <PeriodPicker basePath={r.basePath} current={period.key} menu={r.menu} />

      <TileRow count={4}>
        <Tile hook="sent" label={M.sent} value={r.count(x.sent)} delta={period.compare ? delta(x.sent, x.sentPrev) : null} sub="" words={r.tileWords} />
        <Tile
          hook="delivered"
          label={M.delivered}
          value={pctText(x.delivered, x.sent, R.none)}
          sub={r.count(x.delivered)}
          words={r.tileWords}
        />
        <Tile hook="read" label={M.read} value={pctText(x.read, x.sent, R.none)} sub={r.count(x.read)} words={r.tileWords} />
        <Tile
          hook="failed"
          label={M.failed}
          value={r.count(x.failed)}
          delta={period.compare ? delta(x.failed, x.failedPrev) : null}
          upIsGood={false}
          sub={all > 0 ? M.failedSub.replace("{pct}", String(Math.round((x.failed / all) * 100))) : ""}
          words={r.tileWords}
        />
      </TileRow>
      <p className="-mt-2 mb-4 text-[0.75rem] text-ink-400">{M.readNote}</p>

      <InsightList insights={insights} words={R} money={r.money} title={R.attentionHere} sub={R.attentionHereSub} max={3} />

      {all === 0 && x.inbound === 0 ? (
        <Card className="mb-4">
          <Quiet>{M.nothing}</Quiet>
        </Card>
      ) : (
        <>
          <div className="mb-4 grid items-start gap-4 @4xl:grid-cols-2">
            <Card>
              <CardHeader
                title={M.replies}
                action={
                  canInbox && x.replies.unanswered > 0 ? (
                    <Link href={`/c/${slug}/conversations`} className={buttonClass({ variant: "ghost", size: "sm" })}>
                      {M.openInbox}
                    </Link>
                  ) : undefined
                }
              />
              <div className="grid grid-cols-2 gap-3 px-5 py-4 @md:grid-cols-4" data-replies>
                <Stat label={M.inbound} value={r.count(x.inbound)} />
                <Stat hook="reply" label={M.replyTime} value={minutesText(x.replies.median, R)} />
                <Stat hook="reply-hours" label={M.replyInHours} value={minutesText(x.replies.inHoursMedian, R)} />
                <Stat hook="unanswered" label={M.unanswered} value={r.count(x.replies.unanswered)} />
              </div>
              <Footnote>{M.replyNote}</Footnote>
            </Card>

            <div id="failures" className="scroll-mt-24">
              <Card>
                <CardHeader title={M.failures} />
                {x.failures.length === 0 ? (
                  <div className="px-5">
                    <Quiet>{R.none}</Quiet>
                  </div>
                ) : (
                  <ul className="divide-y divide-line" data-failures={x.failed}>
                    {x.failures.map((f) => (
                      <RankedRow
                        key={f.reason}
                        name={(R.failReasons as Record<string, string>)[f.reason] ?? f.reason}
                        amount={r.count(f.n)}
                        share={x.failed > 0 ? Math.round((f.n / x.failed) * 100) : null}
                        value={f.n}
                        max={failMax}
                      />
                    ))}
                  </ul>
                )}
              </Card>
            </div>
          </div>

          <div className="mb-4 grid items-start gap-4 @4xl:grid-cols-2">
            {x.byKind.length > 0 && (
              <Card>
                <CardHeader title={M.kinds} />
                <div className="@container">
                  <ShareBar
                    parts={x.byKind.map((k) => ({
                      key: k.key,
                      label: (M.kindNames as Record<string, string>)[k.key] ?? k.key,
                      n: k.n,
                    }))}
                  />
                </div>
                <dl className="border-t border-line px-5 py-2 text-sm">
                  <DefLine label={M.optOuts} value={r.count(x.optOuts)} />
                </dl>
              </Card>
            )}

            {x.reminders && (
              <Card>
                <CardHeader title={M.reminders} sub={M.remindersSub} />
                <dl className="px-5 py-3 text-sm" data-reminders>
                  <DefLine label={M.reminded} value={missedPct(x.reminders.reminded)} />
                  <DefLine label={M.notReminded} value={missedPct(x.reminders.not)} />
                </dl>
                <Footnote>{M.remindersNote}</Footnote>
              </Card>
            )}
          </div>

          <div className="mb-4 grid items-start gap-4 @4xl:grid-cols-3">
            {x.automations && x.automations.length > 0 && (
              <Card>
                <CardHeader title={M.automations} />
                <ul className="divide-y divide-line">
                  {x.automations.map((a) => (
                    <LinkRow
                      key={a.id}
                      href={canAutomations ? `/c/${slug}/automations/${a.id}` : null}
                      title={a.name}
                      note={[M.runs.replace("{n}", r.count(a.runs)), a.failed > 0 ? M.failedRuns.replace("{n}", r.count(a.failed)) : null]
                        .filter(Boolean)
                        .join(" · ")}
                    />
                  ))}
                </ul>
              </Card>
            )}

            {x.campaigns && x.campaigns.length > 0 && (
              <Card>
                <CardHeader title={M.campaigns} />
                <ul className="divide-y divide-line">
                  {x.campaigns.map((c) => (
                    <LinkRow
                      key={c.id}
                      href={canCampaigns ? `/c/${slug}/campaigns` : null}
                      title={c.name}
                      note={[
                        M.campaignLine.replace("{sent}", r.count(c.sent)).replace("{total}", r.count(c.total)),
                        c.failed > 0 ? M.failedRuns.replace("{n}", r.count(c.failed)) : null,
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    />
                  ))}
                </ul>
              </Card>
            )}

            {x.ai && (
              <Card>
                <CardHeader title={M.ai} />
                <div className="grid grid-cols-3 gap-3 px-5 py-4">
                  <Stat label={M.aiMessages} value={r.count(x.ai.messages)} />
                  <Stat label={M.aiBookings} value={r.count(x.ai.bookings)} />
                  <Stat label={M.aiEscalations} value={r.count(x.ai.escalations)} />
                </div>
              </Card>
            )}
          </div>
        </>
      )}
    </div>
  );
}
