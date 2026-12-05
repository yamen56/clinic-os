import { redirect } from "next/navigation";
import { DateTime } from "luxon";
import { guardCap } from "@/lib/guard";
import { can } from "@/lib/auth";
import { inClinic } from "@/lib/clinic-api";
import { dictForClinic } from "@/lib/i18n";
import { PageHeader } from "@/components/ui/card";
import { clinicNow } from "@/lib/dates";
import { loadRotaContext } from "@/lib/rota";
import {
  daysFor,
  loadActivity,
  loadAttendancePeople,
  loadAttendanceSettings,
  loadFixes,
  loadPunches,
} from "@/lib/attendance/load";
import { AttendanceBoard, type BoardRow, type LookItem } from "./attendance-client";

/**
 * Attendance, for whoever runs the team (HR step 2, 2026-12-05): what needs a
 * look first, then one day — who was expected, who came, when, and how far
 * each clock-in can be believed. Everybody else is sent to their own timesheet.
 */
export default async function AttendancePage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { slug } = await params;
  const sp = await searchParams;
  const access = await guardCap(slug, "hr");
  if (!can(access, "hr.team")) redirect(access.memberId ? `/c/${slug}/hr/attendance/${access.memberId}` : `/c/${slug}/hr`);
  const t = await dictForClinic(access.clinic.vocabulary);
  const tz = access.clinic.timezone;
  const now = clinicNow(tz);
  const today = now.toISODate()!;
  const asked = typeof sp.d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(sp.d) ? DateTime.fromISO(sp.d, { zone: tz }) : null;
  const date = asked?.isValid && asked.toISODate()! <= today ? asked.toISODate()! : today;

  const data = await inClinic(access, async (c) => {
    const settings = await loadAttendanceSettings(c, access.clinicId);
    if (!settings.on) return null;
    const people = await loadAttendancePeople(c, access.clinicId);
    const ctx = await loadRotaContext(c, access.clinicId, date, date);
    const punches = await loadPunches(c, access.clinicId, date, date, tz);
    const fixes = await loadFixes(c, access.clinicId, date, date, tz);
    const activity = await loadActivity(c, access.clinicId, people.map((p) => p.userId), date, date, tz);

    const rows: BoardRow[] = [];
    for (const p of people) {
      const [day] = daysFor({ person: p, dates: [date], tz, ctx, punches, fixes, activity: activity.get(p.userId), settings, now });
      // Somebody counted from their visits is on the board only when they clocked in anyway.
      if (!p.mustClock && !day.punches.length) continue;
      rows.push({ id: p.id, name: p.name, role: p.role, title: p.title, mustClock: p.mustClock, day });
    }

    // What needs a look, whichever day: asked-for corrections, and doubtful punches of the last month nobody has decided.
    const pending = (
      await c.query(
        `select f.id, f.member_id, u.full_name, f.kind, f.punch_kind, coalesce(f.at, p.at) as day_at, p.kind as p_kind, f.reason
           from attendance_fixes f
           join clinic_members m on m.id = f.member_id
           join users u on u.id = m.user_id
           left join attendance_punches p on p.id = f.punch_id
          where f.clinic_id = $1 and f.status = 'pending'
          order by f.asked_at`,
        [access.clinicId]
      )
    ).rows;
    const doubtful = (
      await c.query(
        `select p.id, p.member_id, u.full_name, p.kind, p.at, p.reasons, p.way, p.evidence->>'distanceM' as distance,
                exists (select 1 from attendance_photos ph where ph.punch_id = p.id and ph.purged_at is null) as photo
           from attendance_punches p
           join clinic_members m on m.id = p.member_id
           join users u on u.id = m.user_id
          where p.clinic_id = $1 and p.confidence = 'check' and p.at > now() - interval '31 days'
            and not exists (
              select 1 from attendance_fixes f
               where f.punch_id = p.id and f.kind in ('void', 'accept') and f.status = 'approved'
            )
          order by p.at desc
          limit 50`,
        [access.clinicId]
      )
    ).rows;
    const look: LookItem[] = [
      ...pending.map(
        (f): LookItem => ({
          type: "fix",
          id: f.id,
          memberId: f.member_id,
          name: f.full_name,
          fixKind: f.kind,
          punchKind: f.punch_kind ?? f.p_kind,
          at: new Date(f.day_at).toISOString(),
          reason: f.reason,
          own: f.member_id === access.memberId && !access.isOwner,
        })
      ),
      ...doubtful.map(
        (p): LookItem => ({
          type: "punch",
          id: p.id,
          memberId: p.member_id,
          name: p.full_name,
          punchKind: p.kind,
          at: new Date(p.at).toISOString(),
          reasons: p.reasons,
          distanceM: p.distance === null ? null : Number(p.distance),
          own: p.member_id === access.memberId && !access.isOwner,
          photo: p.photo === true,
        })
      ),
    ];
    return { rows, look };
  });
  if (!data) redirect(`/c/${slug}/hr`);

  return (
    <>
      <PageHeader title={t.attendance.tabAttendance} />
      <AttendanceBoard key={`${date}:${Date.now()}`} slug={slug} tz={tz} today={today} date={date} rows={data.rows} look={data.look} />
    </>
  );
}
