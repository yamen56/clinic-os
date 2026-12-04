import Link from "next/link";
import { ScrollText } from "lucide-react";
import { guardCap } from "@/lib/guard";
import { can } from "@/lib/auth";
import { withSystem } from "@/lib/db";
import { dictForClinic, getLocale } from "@/lib/i18n";
import {
  activityPeople,
  cursorOf,
  labelOf,
  loadActivity,
  parseFilters,
  type ActivityRow,
} from "@/lib/activity-log";
import { Card, CardHeader } from "@/components/ui/card";
import { EmptyState } from "@/components/ui/misc";
import { ExportMenu } from "@/components/export-menu";
import { buttonClass } from "@/components/ui/button-class";
import { ActivityFilterBar } from "./filter-bar";
import { RestoreFileButton } from "./restore-button";

/**
 * Settings → Activity log (HIPAA work, Phase 6): who signed in, whose file
 * was opened, what changed, what money moved, what was exported or sent, and
 * what Clinicti support did, newest first, a hundred at a time.
 *
 * Behind `settings.audit`: every owner, anyone on full access, and whoever an
 * owner ticks it for. It names patients, so it is never part of a job's
 * defaults.
 */
export default async function ActivityLogPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { slug } = await params;
  const sp = await searchParams;
  const access = await guardCap(slug, "settings.audit");
  const [t, locale] = await Promise.all([dictForClinic(access.clinic.vocabulary), getLocale()]);
  const L = t.activityLog;
  const filters = parseFilters(sp);
  const before = cursorOf(typeof sp.before === "string" ? sp.before : null);

  const { rows, more, people, patientName } = await withSystem(async (c) => {
    const page = await loadActivity(c, { id: access.clinicId, timezone: access.clinic.timezone }, filters, { before });
    const people = await activityPeople(c, access.clinicId);
    const patientName = filters.patient
      ? ((
          await c.query<{ full_name: string }>(`select full_name from patients where id = $1 and clinic_id = $2`, [
            filters.patient,
            access.clinicId,
          ])
        ).rows[0]?.full_name ?? null)
      : null;
    return { ...page, people, patientName };
  });

  const qs = (extra: Record<string, string | null>) => {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries({ ...filters, ...extra })) if (v) p.set(k, v);
    const s = p.toString();
    return s ? `?${s}` : "";
  };
  const exportHref = `/api/c/${slug}/audit/export${qs({})}`;
  const intl = locale === "ar" ? "ar-JO-u-nu-latn" : "en-GB";
  const fmt = new Intl.DateTimeFormat(intl, {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: access.clinic.timezone,
  });
  const patientPhrases = t.patients.overview.activity as Record<string, string>;
  const phrase = (r: ActivityRow) => {
    const l = labelOf(r.action, r.group, L.actions as Record<string, string>);
    return l.kind === "action"
      ? (L.actions as Record<string, string>)[l.key]
      : l.kind === "patient"
        ? patientPhrases[l.key]
        : L.fallback[l.key];
  };
  const last = rows[rows.length - 1];
  const canRestore = can(access, "patients");

  return (
    <Card>
      <CardHeader title={L.title} sub={L.sub} action={<ExportMenu href={exportHref} size="sm" />} />
      <div className="@container grid gap-4 px-5 pb-5">
        {/* Keyed on the filters, so a link that changes them (Newest, a patient's See all) resets the fields too. */}
        <ActivityFilterBar
          key={JSON.stringify(filters)}
          slug={slug}
          filters={filters}
          people={people}
          patientName={patientName}
        />
        {rows.length === 0 ? (
          <EmptyState bare icon={<ScrollText />} title={before ? L.noMore : L.empty} />
        ) : (
          <ul className="grid divide-y divide-line rounded-card border border-line" data-activity-log>
            {rows.map((r) => (
              <li
                key={r.id}
                className="grid gap-1 px-4 py-3 text-[0.8125rem] @xl:grid-cols-[minmax(0,1fr)_auto] @xl:gap-4"
                data-activity-row={r.group}
              >
                <div className="min-w-0">
                  <p className="font-medium text-ink-900">
                    {phrase(r)}
                    {r.note && <span className="ms-1.5 font-normal text-ink-500">· {r.note}</span>}
                  </p>
                  <p className="truncate text-ink-500">
                    <span>{r.bySupport ? `${L.support}${r.actor ? ` (${r.actor})` : ""}` : (r.actor ?? L.someone)}</span>
                    {r.patientId && (
                      <>
                        <span className="mx-1.5 text-ink-300">·</span>
                        {r.patientName ? (
                          <Link
                            href={`/c/${slug}/patients/${r.patientId}`}
                            className="text-brand-700 underline-offset-2 hover:underline"
                          >
                            {r.patientName}
                          </Link>
                        ) : (
                          <span>{L.removedPatient}</span>
                        )}
                      </>
                    )}
                  </p>
                </div>
                <div className="text-[0.75rem] text-ink-400 @xl:text-end">
                  {/* A deleted file still in its 30 days (0134): the owner's undo. */}
                  {r.restorableFileId && canRestore && (
                    <div className="mb-1.5">
                      <RestoreFileButton slug={slug} fileId={r.restorableFileId} />
                    </div>
                  )}
                  <p className="tnum">{fmt.format(new Date(r.at))}</p>
                  {(r.ip || r.device) && (
                    <p className="tnum" dir="ltr">
                      {[r.device, r.ip].filter(Boolean).join(" · ")}
                    </p>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
        {(more || before) && (
          <div className="flex justify-between gap-2">
            {before ? (
              <Link href={`/c/${slug}/settings/activity${qs({})}`} className={buttonClass({ variant: "outline", size: "sm" })}>
                {L.newest}
              </Link>
            ) : (
              <span />
            )}
            {more && last && (
              <Link
                href={`/c/${slug}/settings/activity${qs({ before: last.cursor })}`}
                className={buttonClass({ variant: "outline", size: "sm" })}
                data-activity-older
              >
                {L.older}
              </Link>
            )}
          </div>
        )}
      </div>
    </Card>
  );
}
