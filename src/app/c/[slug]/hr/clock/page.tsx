import { redirect } from "next/navigation";
import { guardCap } from "@/lib/guard";
import { inClinic } from "@/lib/clinic-api";
import { isUuid } from "@/lib/uuid";
import { clinicNow } from "@/lib/dates";
import { cellFor, loadRotaContext, loadRotaPeople, rangesText } from "@/lib/rota";
import { loadAttendanceSettings, loadClockState } from "@/lib/attendance/load";
import { ClockCard } from "../attendance/clock-card";

/**
 * Where the reception screen's QR lands (HR step 3a, 2026-12-05): the phone's
 * camera opens `/c/<slug>/hr/clock?s=<screen>&k=<code>`, and one press clocks
 * in with the code it carried. The code is checked when the button is pressed,
 * not here: it is good for a minute, and a page left open says so then.
 */
export default async function ClockFromScreenPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { slug } = await params;
  const sp = await searchParams;
  const access = await guardCap(slug, "hr");
  const screen = typeof sp.s === "string" && isUuid(sp.s) ? sp.s : null;
  const token = typeof sp.k === "string" && /^[A-Za-z0-9_-]{16}$/.test(sp.k) ? sp.k : null;
  if (!screen || !token || !access.memberId || access.isImpersonating) redirect(`/c/${slug}/hr`);
  const memberId = access.memberId;
  const tz = access.clinic.timezone;
  const today = clinicNow(tz).toISODate()!;

  const clock = await inClinic(access, async (c) => {
    const settings = await loadAttendanceSettings(c, access.clinicId);
    if (!settings.on || !settings.ways.includes("desk")) return null;
    const [me] = await loadRotaPeople(c, access.clinicId, memberId);
    if (!me) return null;
    const ctx = await loadRotaContext(c, access.clinicId, today, today, memberId);
    const cell = cellFor(me, today, tz, ctx);
    return {
      state: await loadClockState(c, access.clinicId, memberId),
      today: cell.state === "work" ? rangesText(cell.ranges) : null,
      photo: settings.photo,
    };
  });
  if (!clock) redirect(`/c/${slug}/hr`);

  return (
    <div className="mx-auto max-w-xl pt-2">
      <ClockCard
        key={clock.state.last?.at ?? "none"}
        slug={slug}
        tz={tz}
        state={clock.state}
        today={clock.today}
        ways={{ phone: false, desk: true }}
        photo={clock.photo}
        scan={{ screen, token }}
      />
    </div>
  );
}
