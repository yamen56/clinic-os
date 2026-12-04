import { guardAdminCap } from "@/lib/guard";
import { withSystem } from "@/lib/db";
import { getDict, getLocale } from "@/lib/i18n";
import { fmtRelative } from "@/lib/dates";
import { storageUsage } from "@/lib/storage";
import { backupAgeHours, lastBackupVerifiedAt, listBackupDetails } from "@/lib/backup";
import { publicLoad } from "@/lib/public-guard";
import { effectiveDailyCap, warmupDay } from "@/lib/whatsapp-ramp";
import { silenceByClinic, SILENCE_MIN_VOLUME, SILENCE_ALERT_RATIO } from "@/lib/whatsapp-health";
import { PageHeader, Card, CardHeader } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import Link from "next/link";
import { Activity, HardDrive, MessageCircle, Sparkles, AlertTriangle, DatabaseBackup, ShieldAlert, Bug, Server } from "lucide-react";

import { internalSecret } from "@/lib/internal-secret";

const WORKER_URL = process.env.WORKER_URL || "http://localhost:4020";
const SECRET = () => internalSecret();

/**
 * Where the archives actually live, said on the page.
 *
 * The bucket name, not the endpoint or any key — enough for whoever is holding
 * the pager to know which door to open, and nothing that helps somebody who
 * should not be opening it. Falls back to the local driver's wording in dev.
 */
const BUCKET_HINT = process.env.S3_BUCKET
  ? `object storage: ${process.env.S3_BUCKET}/_system/backups/`
  : "local disk: ./storage/_system/backups/";

async function workerHealth(): Promise<{
  ok: boolean;
  sessions: { clinicId: string; connected: boolean }[];
  uptime?: number;
  /** Whether the worker can actually load the backup engine. Undefined = old build. */
  backupReady?: boolean;
}> {
  try {
    const res = await fetch(`${WORKER_URL}/health`, {
      headers: { "x-internal-secret": SECRET() },
      cache: "no-store",
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) return { ok: false, sessions: [] };
    return { ok: true, ...(await res.json()) };
  } catch {
    return { ok: false, sessions: [] };
  }
}

export default async function MonitoringPage() {
  await guardAdminCap("monitoring");
  const t = await getDict();
  const locale = await getLocale();
  const health = await workerHealth();

  const data = await withSystem(async (c) => {
    const clinics = (
      await c.query(
        `select cl.id, cl.name, cl.name_ar, cl.slug, cl.subscription_status,
                ws.status as wa_status, ws.phone_number, ws.outbound_today, ws.consecutive_errors,
                ws.paused_until, ws.warmup_started_at, cl.daily_outbound_cap,
                (select count(*) from automation_runs r where r.clinic_id = cl.id and r.status = 'failed'
                   and r.started_at > now() - interval '7 days')::int as failed_runs,
                (select count(*) from messages m where m.clinic_id = cl.id and m.status = 'failed'
                   and m.created_at > now() - interval '7 days')::int as failed_msgs,
                (select max(created_at) from audit_log al where al.clinic_id = cl.id) as last_activity,
                coalesce((select sum(messages_out) from ai_usage a where a.clinic_id = cl.id
                   and a.day > current_date - 30), 0)::int as ai_msgs,
                coalesce((select sum(input_tokens + output_tokens) from ai_usage a where a.clinic_id = cl.id
                   and a.day > current_date - 30), 0)::bigint as ai_tokens
         from clinics cl
         left join whatsapp_sessions ws on ws.clinic_id = cl.id
         order by cl.created_at`
      )
    ).rows;

    const [jobs] = (
      await c.query(
        `select
           count(*) filter (where j.status = 'pending')::int as pending,
           count(*) filter (where j.status = 'failed')::int as failed,
           count(*) filter (where j.status = 'running')::int as running,
           count(*) filter (where j.status = 'pending' and j.run_at < now() - interval '5 minutes')::int as stale
         from jobs j`
      )
    ).rows;

    const failedJobs = (
      await c.query(
        `select j.kind, j.last_error, j.attempts, j.updated_at, cl.slug
         from jobs j left join clinics cl on cl.id = j.clinic_id
         where j.status = 'failed' order by j.updated_at desc limit 10`
      )
    ).rows;

    const outbox = (
      await c.query(
        `select count(*) filter (where status = 'queued')::int as queued,
                count(*) filter (where status = 'failed')::int as failed
         from messages where created_at > now() - interval '7 days'`
      )
    ).rows[0];

    return { clinics, jobs, failedJobs, outbox, silence: await silenceByClinic(c, 30) };
  });

  const usage = await storageUsage();
  const storageMb = (usage.truncated ? "≥" : "") + (usage.bytes / 1024 / 1024).toFixed(1);

  /*
    How long ago the database was last backed up, on the page somebody actually
    looks at.

    Worth a tile of its own because the failure this catches is invisible
    everywhere else: backups stopped for five weeks and every screen in the
    product carried on looking perfectly healthy. A number that goes red is the
    difference between finding that out today and finding it out the morning you
    need the archive.
  */
  const backups = (await listBackupDetails().catch(() => [])).slice(-10).reverse();
  const backupAge = await backupAgeHours().catch(() => Infinity);
  // The last clean `npm run backup:verify`; null when none was ever recorded.
  const lastVerified = await lastBackupVerifiedAt().catch(() => null);
  /*
    Two different questions, and the second is the one that went unanswered for
    five weeks: how long since the last archive, and whether the worker could
    even make one. A worker that cannot load the backup engine reports a stale
    age *eventually*; it reports `backupReady: false` immediately.
  */
  const engineDown = health.ok && health.backupReady === false;
  const openAlerts = await withSystem(async (c) =>
    (
      await c.query(
        `select key, title, detail, opened_at, notifications, severity
           from ops_alerts order by (severity = 'urgent') desc, opened_at`
      )
    ).rows as {
      key: string;
      title: string;
      detail: string;
      opened_at: string;
      notifications: number;
      severity: string;
    }[]
  ).catch(() => []);

  /*
    What the application itself has been throwing.

    Every other panel on this page reports infrastructure — jobs, sends,
    backups, whether the worker is breathing. None of them would have shown a
    server action that 500s for one clinic on one screen, because the database
    is up and `/api/health` answers 200 throughout. That fault used to reach us
    only when the clinic sent a WhatsApp message about it.

    Grouped by fingerprint, worst-recent first, unresolved only. Ten is
    deliberate: this is a "what is broken right now" list, not a log, and a page
    of them would be read exactly as attentively as no page at all.
  */
  const appErrors = await withSystem(async (c) =>
    (
      await c.query(
        `select fingerprint, message, route, kind, count, first_seen, last_seen, last_digest
           from app_errors
          where resolved_at is null
          order by last_seen desc
          limit 10`
      )
    ).rows as {
      fingerprint: string;
      message: string;
      route: string | null;
      kind: string | null;
      count: number;
      first_seen: string;
      last_seen: string;
      last_digest: string | null;
    }[]
  ).catch(() => []);

  /*
    What each worker is carrying, and what a WhatsApp session actually costs.

    DEPLOY.md's "60–100 clinics per worker" was an estimate, and said so. The
    megabytes-per-session figure below is the measured version of it: with it,
    "when do we need a second worker" is arithmetic instead of a guess, and the
    answer can be written back into DEPLOY.md from real numbers.
  */
  const workers = await withSystem(async (c) =>
    (
      await c.query(
        `select worker_id, sessions, rss_mb, heap_mb, version, started_at, updated_at
           from worker_instances
          order by started_at`
      )
    ).rows as {
      worker_id: string;
      sessions: number;
      rss_mb: number;
      heap_mb: number;
      version: string;
      started_at: string;
      updated_at: string;
    }[]
  ).catch(() => []);
  const load = publicLoad();
  const backupLabel = engineDown
    ? "engine down"
    : backupAge === Infinity
      ? "never"
      : backupAge < 48
        ? `${Math.floor(backupAge)}h ago`
        : `${Math.floor(backupAge / 24)}d ago`;

  return (
    <>
      <PageHeader
        title={t.admin.monitoring}
        action={
          <Badge status={health.ok ? "confirmed" : "no_show"} dot>
            {health.ok
              ? `Worker up · ${Math.floor((health.uptime ?? 0) / 60)}m`
              : "Worker unreachable"}
          </Badge>
        }
      />

      <div className="mb-4 grid grid-cols-2 gap-3 lg:grid-cols-6">
        {[
          { icon: <Activity className="h-4 w-4" />, label: "Jobs pending", value: data.jobs.pending, warn: data.jobs.stale > 0 },
          { icon: <AlertTriangle className="h-4 w-4" />, label: "Jobs failed", value: data.jobs.failed, warn: data.jobs.failed > 0 },
          { icon: <MessageCircle className="h-4 w-4" />, label: "Outbox queued", value: data.outbox.queued, warn: data.outbox.failed > 0 },
          { icon: <HardDrive className="h-4 w-4" />, label: "Storage (MB)", value: storageMb, warn: false },
          {
            icon: <DatabaseBackup className="h-4 w-4" />,
            label: "Last backup",
            value: backupLabel,
            // A day and a half: past a missed nightly run, before a second one.
            warn: backupAge >= 36 || engineDown,
          },
          {
            /*
              Anonymous work in flight, against the share of the connection pool
              it is allowed — see lib/public-guard. The number to read is the
              second one: requests shed since boot. Zero is the normal state, so
              anything else means the booking or signing links are being hit
              harder than the pool can serve, which is what an attack looks like
              from in here. It counts this replica only.
            */
            icon: <ShieldAlert className="h-4 w-4" />,
            label: "Public load",
            value: `${load.inFlight}/${load.max}${load.shed ? ` · ${load.shed} shed` : ""}`,
            warn: load.shed > 0,
          },
        ].map((s, i) => (
          <Card key={i} className="p-4">
            <div className="flex items-center gap-1.5 text-[0.8125rem] text-ink-500">
              {s.icon}
              {s.label}
            </div>
            <div className={`mt-1 text-2xl font-semibold tnum ${s.warn ? "text-danger" : ""}`}>
              {s.value}
            </div>
          </Card>
        ))}
      </div>

      <Card className="mb-4">
        <CardHeader title="WhatsApp sessions & AI spend" sub="Per clinic, last 30 days" />
        <div className="overflow-x-auto">
          <table className="w-full min-w-[52rem] text-sm">
            <thead>
              <tr className="border-b border-line text-[0.75rem] uppercase tracking-wide text-ink-400">
                <th className="px-5 py-2 text-start font-semibold">Clinic</th>
                <th className="px-3 py-2 text-start font-semibold">WhatsApp</th>
                <th className="px-3 py-2 text-end font-semibold">Sent today</th>
                {/*
                  The share of 30-day outbound that went into conversations the
                  patient never replied in. The closest thing to a ban predictor
                  available from in here — WhatsApp bans on reports, and the
                  people who report are the people who never write back. Greyed
                  under the volume floor, where the ratio is noise.
                */}
                <th className="px-3 py-2 text-end font-semibold" title="Outbound into threads that never got a reply, 30 days">
                  Cold
                </th>
                <th className="px-3 py-2 text-end font-semibold">AI replies</th>
                <th className="px-3 py-2 text-end font-semibold">AI tokens</th>
                <th className="px-3 py-2 text-start font-semibold">Errors</th>
                <th className="px-5 py-2 text-start font-semibold">{t.admin.lastActivity}</th>
              </tr>
            </thead>
            <tbody>
              {data.clinics.map((cl) => {
                const live = health.sessions.find((s) => s.clinicId === cl.id);
                const paused = cl.paused_until && new Date(cl.paused_until) > new Date();
                return (
                  <tr key={cl.id} className="border-b border-line last:border-0">
                    <td className="px-5 py-2.5">
                      <Link href={`/admin/clinics/${cl.slug}`} className="font-medium hover:text-brand-700">
                        {cl.name_ar || cl.name}
                      </Link>
                    </td>
                    <td className="px-3 py-2.5">
                      <Badge status={cl.wa_status === "connected" ? "confirmed" : "no_show"} dot>
                        {cl.wa_status ?? "—"}
                      </Badge>
                      {live && !live.connected && <span className="ms-1 text-[length:max(11px,0.6875rem)] text-st-pending">(worker: down)</span>}
                      {paused && <Badge status="pending">paused</Badge>}
                    </td>
                    <td className="px-3 py-2.5 text-end tnum">
                      {cl.outbound_today ?? 0}
                      <span className="text-ink-400">/{effectiveDailyCap(cl.daily_outbound_cap, cl.warmup_started_at)}</span>
                      {/* Says why the cap is low, so a warming number does not
                          read as a misconfiguration. */}
                      {warmupDay(cl.warmup_started_at) !== null && (
                        <span className="ms-1 text-[length:max(11px,0.6875rem)] text-ink-400">
                          day {warmupDay(cl.warmup_started_at)}
                        </span>
                      )}
                    </td>
                    <td className="px-3 py-2.5 text-end tnum">
                      {(() => {
                        const s = data.silence.find((x) => x.clinicId === cl.id);
                        if (!s || s.out === 0) return <span className="text-ink-400">—</span>;
                        const pct = Math.round(s.ratio * 100);
                        const quiet = s.out < SILENCE_MIN_VOLUME;
                        return (
                          <span
                            className={
                              quiet
                                ? "text-ink-400"
                                : s.ratio >= SILENCE_ALERT_RATIO
                                  ? "text-danger"
                                  : ""
                            }
                            title={`${s.cold} of ${s.out} outbound in 30 days`}
                          >
                            {pct}%
                          </span>
                        );
                      })()}
                    </td>
                    <td className="px-3 py-2.5 text-end tnum">{cl.ai_msgs}</td>
                    <td className="px-3 py-2.5 text-end tnum">{Number(cl.ai_tokens).toLocaleString("en-GB")}</td>
                    <td className="px-3 py-2.5">
                      {cl.failed_runs > 0 && <Badge status="danger">{cl.failed_runs} runs</Badge>}
                      {cl.failed_msgs > 0 && <Badge status="danger">{cl.failed_msgs} msgs</Badge>}
                      {cl.consecutive_errors > 0 && <Badge status="pending">{cl.consecutive_errors} wa</Badge>}
                      {!cl.failed_runs && !cl.failed_msgs && !cl.consecutive_errors && (
                        <span className="text-ink-300">—</span>
                      )}
                    </td>
                    <td className="px-5 py-2.5 text-[0.8125rem] text-ink-500" suppressHydrationWarning>
                      {cl.last_activity ? fmtRelative(cl.last_activity, locale) : "—"}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </Card>

      {data.failedJobs.length > 0 && (
        <Card>
          <CardHeader
            title={
              <span className="flex items-center gap-2">
                <AlertTriangle className="h-4 w-4 text-danger" />
                Failed jobs
              </span>
            }
          />
          <ul className="divide-y divide-line">
            {data.failedJobs.map((j, i) => (
              <li key={i} className="px-5 py-2.5 text-[0.8125rem]">
                <div className="flex items-center gap-2">
                  <span className="font-medium">{j.kind}</span>
                  {j.slug && <Badge status="neutral">{j.slug}</Badge>}
                  <span className="text-ink-400">· {j.attempts} attempts</span>
                </div>
                <div className="mt-0.5 truncate text-ink-500">{j.last_error}</div>
              </li>
            ))}
          </ul>
        </Card>
      )}

      {/*
        What the platform has already emailed somebody about.

        Only rendered when something is open, because the value of this card is
        that seeing it at all means something. An always-present "0 open alerts"
        panel is another green box to stop noticing, which is the habit that let
        the backups fail for five weeks.
      */}
      {openAlerts.length > 0 && (
        <Card
          className={`mt-4 ${
            openAlerts.some((a) => a.severity === "urgent") ? "border-danger/40" : ""
          }`}
        >
          <CardHeader
            title={
              <span className="flex items-center gap-2">
                <ShieldAlert
                  className={`h-4 w-4 ${
                    openAlerts.some((a) => a.severity === "urgent")
                      ? "text-danger"
                      : "text-ink-400"
                  }`}
                />
                Open alerts
              </span>
            }
            sub="Open conditions; the urgent ones have also been emailed"
          />
          <ul className="divide-y divide-line">
            {openAlerts.map((a) => {
              /*
                Notices are the reason this list is worth opening now.

                Since severity was introduced they are the conditions that
                deliberately never send mail — a WhatsApp session flapping, a
                table growing — so this page is the only place they appear at
                all. Showing them in the same red as a dead worker would undo
                the distinction on the screen it was made for.
              */
              const urgent = a.severity === "urgent";
              return (
                <li key={a.key} className="px-5 py-2.5 text-[0.8125rem]">
                  <div className="flex items-center justify-between gap-3">
                    <span
                      className={`font-medium ${urgent ? "text-danger" : "text-ink-700"}`}
                    >
                      {!urgent && (
                        <span className="mr-1.5 rounded bg-sunken px-1.5 py-0.5 text-[length:max(11px,0.6875rem)] font-normal text-ink-500">
                          not emailed
                        </span>
                      )}
                      {a.title}
                    </span>
                    <span className="shrink-0 text-ink-400">
                      {fmtRelative(a.opened_at, locale)}
                      {a.notifications > 1 ? ` · sent ${a.notifications}×` : ""}
                    </span>
                  </div>
                  <div className="mt-0.5 text-ink-500">{a.detail}</div>
                </li>
              );
            })}
          </ul>
        </Card>
      )}

      {/*
        The fleet, and what one WhatsApp session costs in memory.

        Always rendered when there is a worker at all, unlike the alert cards —
        this is a number somebody goes looking for when deciding whether to add
        a replica, not a condition that should only appear when it is wrong.
      */}
      {workers.length > 0 && (
        <Card className="mt-4">
          <CardHeader
            title={
              <span className="flex items-center gap-2">
                <Server className="h-4 w-4 text-brand-700" />
                Workers
              </span>
            }
            sub="Each process, what it is holding, and the measured cost per WhatsApp session"
          />
          <ul className="divide-y divide-line">
            {workers.map((w) => {
              // Stale means the container is gone; the row outlives it by design
              // so "no workers at all" and "this one died" stay distinguishable.
              const stale = Date.now() - new Date(w.updated_at).getTime() > 5 * 60_000;
              /*
                Rounded to whole megabytes and only shown once there is a
                session to divide by. The baseline is not subtracted because a
                worker with no sessions is right there in the list to compare
                against, and a derived number that quietly assumes a constant is
                worse than two honest ones.
              */
              const perSession = w.sessions > 0 ? Math.round(w.rss_mb / w.sessions) : null;
              return (
                <li key={w.worker_id} className="px-5 py-2.5 text-[0.8125rem]">
                  <div className="flex items-center justify-between gap-3">
                    <span className={`font-medium ${stale ? "text-danger" : "text-ink-700"}`}>
                      <code className="text-[0.75rem]">{w.worker_id.slice(0, 12)}</code>
                      {stale && <span className="ms-2">last seen {fmtRelative(w.updated_at, locale)}</span>}
                    </span>
                    <span className="shrink-0 text-ink-400">
                      up {fmtRelative(w.started_at, locale)}
                    </span>
                  </div>
                  <div className="mt-0.5 flex flex-wrap items-center gap-x-3 text-ink-500">
                    <span>
                      {w.sessions} session{w.sessions === 1 ? "" : "s"}
                    </span>
                    <span className="num tnum">{w.rss_mb} MB resident</span>
                    <span className="num tnum text-ink-400">{w.heap_mb} MB heap</span>
                    {perSession !== null && (
                      <span className="num tnum">≈{perSession} MB per session</span>
                    )}
                    {w.version && <span className="text-[0.75rem] text-ink-400">{w.version}</span>}
                  </div>
                </li>
              );
            })}
          </ul>
        </Card>
      )}

      {/*
        What the application is throwing, as opposed to what the platform is.

        Same rule as the alerts card above: only rendered when there is
        something, because a permanent "0 errors" panel is one more green box to
        stop reading. The count is the point — a fault that has fired four
        thousand times since Tuesday is a different decision from one that fired
        once, and neither is visible from a log line.
      */}
      {appErrors.length > 0 && (
        <Card className="mt-4 border-danger/40">
          <CardHeader
            title={
              <span className="flex items-center gap-2">
                <Bug className="h-4 w-4 text-danger" />
                Application errors
              </span>
            }
            sub="Unresolved, grouped by fault, most recent first"
          />
          <ul className="divide-y divide-line">
            {appErrors.map((e) => (
              <li key={e.fingerprint} className="px-5 py-2.5 text-[0.8125rem]">
                <div className="flex items-start justify-between gap-3">
                  <span className="min-w-0 font-medium text-ink-700">{e.message}</span>
                  <span className="shrink-0 text-ink-400">
                    {fmtRelative(e.last_seen, locale)}
                    {e.count > 1 ? ` · ${e.count}×` : ""}
                  </span>
                </div>
                <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-ink-500">
                  {e.route && <code className="text-[0.75rem]">{e.route}</code>}
                  {e.kind && <Badge status="neutral">{e.kind}</Badge>}
                  {/*
                    The digest is what a production client-side error reports
                    instead of a stack, so it is the only way to tie the red
                    screen a clinic photographed to the fault behind it.
                  */}
                  {e.last_digest && (
                    <span className="text-[0.75rem] text-ink-400">digest {e.last_digest}</span>
                  )}
                  {e.count > 1 && (
                    <span className="text-[0.75rem] text-ink-400">
                      first {fmtRelative(e.first_seen, locale)}
                    </span>
                  )}
                </div>
              </li>
            ))}
          </ul>
        </Card>
      )}

      {/*
        The archives themselves, not just how old the newest one is.

        Deliberately a list and not a download. Every one of these files is
        every patient record in every clinic, and a button here would make the
        whole database one compromised admin session away from walking out of
        the building. Seeing that last night's ran, and that it is a plausible
        size, is what this page is for; fetching one is a deliberate act with
        the storage credentials, written down in DEPLOY.md.
      */}
      <Card className="mt-4">
        <CardHeader
          title={
            <span className="flex items-center gap-2">
              <DatabaseBackup className="h-4 w-4 text-brand-700" />
              Database backups
            </span>
          }
          sub={`Nightly, kept 14 days plus one a month for a year · ${BUCKET_HINT} · last test-restore: ${
            lastVerified ? fmtRelative(lastVerified.toISOString(), locale) : "never"
          }`}
        />
        {backups.length === 0 ? (
          <p className="px-5 py-4 text-[0.8125rem] text-danger">
            No archives at all. The database is not backed up.
          </p>
        ) : (
          <ul className="divide-y divide-line">
            {backups.map((b) => (
              <li key={b.key} className="flex items-center justify-between gap-3 px-5 py-2.5 text-[0.8125rem]">
                <span className="truncate font-mono text-[0.75rem]">{b.name}</span>
                <span className="flex shrink-0 items-center gap-3 text-ink-500">
                  {/*
                    A size worth reading: an archive that suddenly weighs a
                    fraction of the one before it is the shape of a dump that
                    stopped halfway, and no age check would notice.
                  */}
                  {/* Said for every row, so "encrypted" is read as a fact and not as the absence of a warning. */}
                  <span className={b.encrypted ? "text-ink-400" : "text-warning"}>
                    {b.encrypted ? "encrypted" : "not encrypted"}
                  </span>
                  <span className="tnum">{(b.bytes / 1048576).toFixed(2)} MB</span>
                  <span className="tnum text-ink-400">
                    {b.takenAt ? fmtRelative(b.takenAt.toISOString(), locale) : "—"}
                  </span>
                </span>
              </li>
            ))}
          </ul>
        )}
      </Card>

      {data.clinics.some((c) => Number(c.ai_tokens) > 0) && (
        <Card className="mt-4">
          <CardHeader
            title={
              <span className="flex items-center gap-2">
                <Sparkles className="h-4 w-4 text-brand-700" />
                AI spend
              </span>
            }
            sub="Tokens across all clinics, last 30 days"
          />
          <div className="px-5 py-4 text-2xl font-semibold tnum">
            {data.clinics
              .reduce((s, c) => s + Number(c.ai_tokens), 0)
              .toLocaleString("en-GB")}
          </div>
        </Card>
      )}
    </>
  );
}
