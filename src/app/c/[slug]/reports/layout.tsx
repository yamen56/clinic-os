import { redirect } from "next/navigation";
import { guardClinic } from "@/lib/guard";
import { landingPathIn } from "@/lib/permissions";
import { reportAccess } from "@/lib/reports/access";
import { ReportsFrame } from "@/components/reports/reports-frame";

/**
 * Reports (2026-12-03): the clinic's figures, read rather than worked — one
 * section, a tab per area, the same period on every tab.
 *
 * Yamen asked for "in-detail reporting for everything in the system … not
 * complicated, everything clear and easy to access … the analytics should
 * really help the clinic see what needs fixing or changing … limited in
 * what is seen by permissions". So: an Overview that opens on what needs
 * attention; one tab per area, each ticked separately in the access editor;
 * and "My work" for every doctor, which shows them their own figures only.
 *
 * Not a gate. Next renders a layout and its page at the same time, so each
 * page checks its own tab (lib/reports/access `requireReportTab`); this only
 * draws the strip, and sends somebody with no tab at all to where they start.
 */
export default async function ReportsLayout({
  children,
  params,
}: {
  children: React.ReactNode;
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await params;
  const access = await guardClinic(slug);
  const { tabs } = reportAccess(access);
  if (tabs.length === 0) redirect(landingPathIn(slug, access.caps));
  return (
    <ReportsFrame slug={slug} tabs={tabs}>
      {children}
    </ReportsFrame>
  );
}
