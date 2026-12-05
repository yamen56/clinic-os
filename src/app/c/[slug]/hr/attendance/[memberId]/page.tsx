import { redirect } from "next/navigation";
import { DateTime } from "luxon";
import { guardCap } from "@/lib/guard";
import { can } from "@/lib/auth";
import { inClinic } from "@/lib/clinic-api";
import { PageHeader } from "@/components/ui/card";
import { clinicNow } from "@/lib/dates";
import { loadRotaContext } from "@/lib/rota";
import { monthTotals } from "@/lib/attendance/day";
import {
  daysFor,
  loadActivity,
  loadAttendancePeople,
  loadAttendanceSettings,
  loadFixes,
  loadPunches,
  monthLocked,
} from "@/lib/attendance/load";
import { Timesheet, type FixView } from "../attendance-client";

/**
 * One person's month (HR step 2, 2026-12-05): every day as expected and as
 * done, the totals payroll will read, and the corrections asked for and
 * decided. A person sees their own; whoever runs the team sees anybody's.
 */
export default async function TimesheetPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string; memberId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { slug, memberId } = await params;
  const sp = await searchParams;
  const access = await guardCap(slug, "hr");
  const team = can(access, "hr.team");
  const own = memberId === access.memberId;
  if (!team && !own) redirect(access.memberId ? `/c/${slug}/hr/attendance/${access.memberId}` : `/c/${slug}/hr`);
  if (!/^[0-9a-f-]{36}$/i.test(memberId)) redirect(`/c/${slug}/hr/attendance`);

  const tz = access.clinic.timezone;
  const now = clinicNow(tz);
  const today = now.toISODate()!;
  const asked = typeof sp.m === "string" && /^\d{4}-\d{2}$/.test(sp.m) ? DateTime.fromISO(`${sp.m}-01`, { zone: tz }) : null;
  const first = (asked?.isValid && asked <= now ? asked : now).startOf("month");
  const last = first.endOf("month");
  const dates: string[] = [];
  for (let d = first; d <= last && d.toISODate()! <= today; d = d.plus({ days: 1 })) dates.push(d.toISODate()!);
  const from = first.toISODate()!;
  const to = last.toISODate()!;

  const data = await inClinic(access, async (c) => {
    const settings = await loadAttendanceSettings(c, access.clinicId);
    if (!settings.on) return null;
    const [person] = await loadAttendancePeople(c, access.clinicId, memberId);
    if (!person) return null;
    const ctx = await loadRotaContext(c, access.clinicId, from, to, memberId);
    const punches = await loadPunches(c, access.clinicId, from, to, tz, memberId);
    const fixes = await loadFixes(c, access.clinicId, from, to, tz, memberId);
    const activity = await loadActivity(c, access.clinicId, [person.userId], from, to, tz);
    const days = daysFor({ person, dates, tz, ctx, punches, fixes, activity: activity.get(person.userId), settings, now }).reverse();
    const punchKind = new Map(punches.map((p) => [p.id, p.kind]));
    const fixViews: FixView[] = fixes
      .slice()
      .reverse()
      .map((f) => ({
        id: f.id,
        kind: f.kind,
        punchKind: (f.punch_kind ?? (f.punch_id ? punchKind.get(f.punch_id) : null) ?? "in") as "in" | "out",
        at: new Date(f.day_at).toISOString(),
        reason: f.reason,
        status: f.status,
        askedBy: f.asked_by_name,
        decidedBy: f.decided_by_name,
        note: f.decision_note,
      }));
    return {
      person: { id: person.id, name: person.name, mustClock: person.mustClock },
      days,
      totals: monthTotals(days),
      fixes: fixViews,
      locked: await monthLocked(c, access.clinicId, from),
    };
  });
  if (!data) redirect(`/c/${slug}/hr`);

  return (
    <>
      <PageHeader title={data.person.name} />
      <Timesheet
        key={`${from}:${Date.now()}`}
        slug={slug}
        tz={tz}
        today={today}
        month={first.toFormat("yyyy-MM")}
        monthEnded={first.plus({ months: 1 }) <= now}
        person={data.person}
        days={data.days}
        totals={data.totals}
        fixes={data.fixes}
        locked={data.locked}
        team={team}
        own={own}
        mayDecide={!own || access.isOwner}
      />
    </>
  );
}
