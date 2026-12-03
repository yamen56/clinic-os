"use client";

import { usePathname, useSearchParams } from "next/navigation";
import { useEffect, useState } from "react";
import {
  BriefcaseMedical,
  Building2,
  CalendarDays,
  ClipboardList,
  Coins,
  Gauge,
  MessageCircle,
  Stethoscope,
  Users,
  type LucideIcon,
} from "lucide-react";
import { LinkTabs } from "@/components/ui/misc";
import { useI18n } from "@/lib/i18n/client";
import { reportHref, reportTabOf, type ReportTab } from "@/lib/reports/tabs";

const ICONS: Record<ReportTab, LucideIcon> = {
  overview: Gauge,
  mine: Stethoscope,
  appointments: CalendarDays,
  patients: Users,
  treatments: ClipboardList,
  money: Coins,
  team: BriefcaseMedical,
  messages: MessageCircle,
  branches: Building2,
};

/**
 * The strip across the top of Reports, and the page under it — the Finance
 * frame's behaviour (2026-11-15): the pressed tab lights at once, the page
 * that is there fades back while the next one is read, and the next replaces
 * it whole.
 *
 * Each tab carries the period on screen (`?p=`), so moving from Appointments
 * to Team keeps the same months — reading one stretch of time from several
 * sides is what the section is for.
 */
export function ReportsFrame({ slug, tabs, children }: { slug: string; tabs: ReportTab[]; children: React.ReactNode }) {
  const { t } = useI18n();
  const pathname = usePathname();
  const p = useSearchParams().get("p");
  const here = reportTabOf(pathname);
  const [pressed, setPressed] = useState<ReportTab | null>(null);
  useEffect(() => setPressed(null), [pathname]);
  const going = pressed !== null && pressed !== here ? pressed : null;
  const current = going ?? here;

  return (
    <>
      <LinkTabs
        onSelect={(k) => setPressed(k as ReportTab)}
        tabs={tabs.map((tab) => {
          const Icon = ICONS[tab];
          return {
            key: tab,
            href: reportHref(slug, tab, p),
            label: (
              <span className="flex items-center gap-2">
                <Icon className="h-4 w-4 shrink-0" aria-hidden />
                {t.reports.tabs[tab]}
              </span>
            ),
            active: current === tab,
          };
        })}
      />
      <div
        className={`transition-opacity duration-200 ease-out ${going ? "pointer-events-none opacity-55 delay-150" : "opacity-100 delay-0"}`}
        aria-busy={going ? true : undefined}
        data-reports-body={going ? "pending" : "ready"}
      >
        {children}
      </div>
    </>
  );
}

