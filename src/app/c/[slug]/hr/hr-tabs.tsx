"use client";

import { useEffect, useState } from "react";
import { usePathname } from "next/navigation";
import { CalendarRange, Fingerprint, Settings2 } from "lucide-react";
import { LinkTabs } from "@/components/ui/misc";
import { useI18n } from "@/lib/i18n/client";

type Tab = "rota" | "attendance" | "settings";

export function HrTabs({
  slug,
  attendance,
  settings,
  children,
}: {
  slug: string;
  attendance: boolean;
  settings: boolean;
  children: React.ReactNode;
}) {
  const { t } = useI18n();
  const T = t.attendance;
  const pathname = usePathname();
  const base = `/c/${slug}/hr`;
  const here: Tab = pathname.startsWith(`${base}/attendance`) ? "attendance" : pathname.startsWith(`${base}/settings`) ? "settings" : "rota";
  const [pressed, setPressed] = useState<Tab | null>(null);
  useEffect(() => setPressed(null), [pathname]);
  const current = pressed ?? here;

  const tabs: { key: Tab; href: string; label: string; Icon: typeof CalendarRange }[] = [
    { key: "rota", href: base, label: T.tabRota, Icon: CalendarRange },
    ...(attendance ? [{ key: "attendance" as const, href: `${base}/attendance`, label: T.tabAttendance, Icon: Fingerprint }] : []),
    ...(settings ? [{ key: "settings" as const, href: `${base}/settings`, label: T.tabSettings, Icon: Settings2 }] : []),
  ];

  return (
    <>
      <LinkTabs
        onSelect={(k) => setPressed(k as Tab)}
        tabs={tabs.map(({ key, href, label, Icon }) => ({
          key,
          href,
          active: current === key,
          label: (
            <span className="flex items-center gap-2" data-hr-tab={key}>
              <Icon className="h-4 w-4 shrink-0" aria-hidden />
              {label}
            </span>
          ),
        }))}
      />
      {children}
    </>
  );
}
