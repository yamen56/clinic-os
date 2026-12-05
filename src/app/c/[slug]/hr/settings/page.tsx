import { redirect } from "next/navigation";
import { cookies } from "next/headers";
import { guardCap } from "@/lib/guard";
import { can } from "@/lib/auth";
import { inClinic } from "@/lib/clinic-api";
import { dictForClinic } from "@/lib/i18n";
import { PageHeader } from "@/components/ui/card";
import { loadAttendancePeople, loadAttendanceSettings } from "@/lib/attendance/load";
import { SCREEN_COOKIE, parseScreenCookie } from "@/lib/attendance/desk-code";
import { AttendanceSettingsClient } from "./settings-client";

/**
 * HR's settings (step 2, 2026-12-05): whether the team clocks in at all, how,
 * where the clinic is, and who is expected to. The owner's terms — whoever
 * manages the staff (`settings.staff`).
 */
export default async function HrSettingsPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const access = await guardCap(slug, "hr");
  if (!can(access, "settings.staff")) redirect(`/c/${slug}/hr`);
  const t = await dictForClinic(access.clinic.vocabulary);

  const data = await inClinic(access, async (c) => {
    const settings = await loadAttendanceSettings(c, access.clinicId);
    const networks = (
      await c.query(
        `select id, ip, label, last_seen_at from clinic_networks where clinic_id = $1 order by created_at`,
        [access.clinicId]
      )
    ).rows.map((n: { id: string; ip: string; label: string; last_seen_at: Date | null }) => ({
      id: n.id,
      ip: n.ip,
      label: n.label,
      lastSeen: n.last_seen_at ? new Date(n.last_seen_at).toISOString() : null,
    }));
    const screens = (
      await c.query(
        `select id, name, last_seen_at from attendance_screens where clinic_id = $1 and revoked_at is null order by created_at`,
        [access.clinicId]
      )
    ).rows.map((x: { id: string; name: string; last_seen_at: Date | null }) => ({
      id: x.id,
      name: x.name,
      lastSeen: x.last_seen_at ? new Date(x.last_seen_at).toISOString() : null,
    }));
    const people = (await loadAttendancePeople(c, access.clinicId)).map((p) => ({
      id: p.id,
      name: p.name,
      clockMode: p.clockMode,
      mustClock: p.mustClock,
      deal: p.deal,
    }));
    return { settings, networks, screens, people };
  });

  const paired = parseScreenCookie((await cookies()).get(SCREEN_COOKIE)?.value);
  const thisScreen = paired && data.screens.some((x) => x.id === paired.id) ? paired.id : null;

  return (
    <>
      <PageHeader title={t.attendance.tabSettings} />
      {/* Not keyed to the render: the form is held here until Save, and a revalidation must not reset it. */}
      <AttendanceSettingsClient
        slug={slug}
        tz={access.clinic.timezone}
        settings={data.settings}
        networks={data.networks}
        screens={data.screens}
        thisScreen={thisScreen}
        people={data.people}
      />
    </>
  );
}
