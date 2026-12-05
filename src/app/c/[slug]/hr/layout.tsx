import { guardCap } from "@/lib/guard";
import { can } from "@/lib/auth";
import { inClinic } from "@/lib/clinic-api";
import { loadAttendanceSettings } from "@/lib/attendance/load";
import { HrTabs } from "./hr-tabs";

/**
 * HR's strip: the rota, attendance once the owner has turned it on, and the
 * owner's settings. Not a gate — Next renders a layout and its page at once,
 * so every page guards itself (the reports rule).
 */
export default async function HrLayout({ children, params }: { children: React.ReactNode; params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const access = await guardCap(slug, "hr");
  const settings = await inClinic(access, (c) => loadAttendanceSettings(c, access.clinicId));
  return (
    <HrTabs slug={slug} attendance={settings.on} settings={can(access, "settings.staff")}>
      {children}
    </HrTabs>
  );
}
