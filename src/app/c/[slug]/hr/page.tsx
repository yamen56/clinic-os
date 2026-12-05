import { DateTime } from "luxon";
import { guardCap } from "@/lib/guard";
import { can } from "@/lib/auth";
import { inClinic } from "@/lib/clinic-api";
import { dictForClinic } from "@/lib/i18n";
import { PageHeader } from "@/components/ui/card";
import { clinicNow } from "@/lib/dates";
import { parseWeeklyHours } from "@/lib/hours";
import { cellFor, coverageFor, inRanges, loadRotaContext, loadRotaPeople, rangesText, weekStartOf, type DayCell } from "@/lib/rota";
import { loadAttendanceSettings, loadClockState } from "@/lib/attendance/load";
import { phoneCanClock } from "@/lib/attendance/settings";
import { HrClient, type OnCallNow } from "./hr-client";
import { ClockCard } from "./attendance/clock-card";

/**
 * HR (2026-12-05), step 1: the rota.
 *
 * Everybody sees their own week here; whoever holds `hr.team` sees everybody's,
 * with each day's bookings beside it and who is on call now, and changes it.
 * `hr` is masked where the clinic does not have the module, so the guard sends
 * a member of such a clinic home like any other section they cannot open.
 */
export default async function HrPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { slug } = await params;
  const sp = await searchParams;
  const access = await guardCap(slug, "hr");
  const t = await dictForClinic(access.clinic.vocabulary);
  const tz = access.clinic.timezone;
  const now = clinicNow(tz);
  const today = now.toISODate()!;
  const team = can(access, "hr.team");

  const asked = typeof sp.w === "string" && /^\d{4}-\d{2}-\d{2}$/.test(sp.w) ? DateTime.fromISO(sp.w, { zone: tz }) : null;
  const start = weekStartOf(asked?.isValid ? asked : now);
  const days = Array.from({ length: 7 }, (_, i) => start.plus({ days: i }).toISODate()!);
  // Somebody without a membership (a support visit) has no rota of their own.
  const memberId = team ? undefined : (access.memberId ?? null);

  /*
    The clock, for whoever has a membership here while the owner has turned
    attendance on (HR step 2). Read whatever week is on screen: it is about now.
  */
  const clock = await inClinic(access, async (c) => {
    if (!access.memberId || access.isImpersonating) return null;
    const settings = await loadAttendanceSettings(c, access.clinicId);
    if (!phoneCanClock(settings)) return null;
    const [me] = await loadRotaPeople(c, access.clinicId, access.memberId);
    if (!me) return null;
    const ctx = await loadRotaContext(c, access.clinicId, today, today, access.memberId);
    const cell = cellFor(me, today, tz, ctx);
    return {
      state: await loadClockState(c, access.clinicId, access.memberId),
      today: cell.state === "work" ? rangesText(cell.ranges) : null,
      ways: { phone: settings.ways.includes("phone"), desk: settings.ways.includes("desk") },
      photo: settings.photo,
    };
  });

  const data = await inClinic(access, async (c) => {
    if (memberId === null) return null;
    const people = await loadRotaPeople(c, access.clinicId, memberId);
    const ctx = await loadRotaContext(c, access.clinicId, days[0], days[6], memberId);
    const cells: Record<string, DayCell[]> = Object.fromEntries(people.map((p) => [p.id, days.map((d) => cellFor(p, d, tz, ctx))]));
    const clinicHours = ctx.clinicHours;
    if (!team) return { people, cells, clinicHours, coverage: null, onCallNow: [] as OnCallNow[] };

    const bookings = (
      await c.query(
        `select starts_at from appointments
          where clinic_id = $1 and status <> 'cancelled'
            and starts_at >= ($2::date)::timestamp at time zone $4
            and starts_at < ($3::date + 1)::timestamp at time zone $4`,
        [access.clinicId, days[0], days[6], tz]
      )
    ).rows.map((r: { starts_at: Date }) => {
      const s = DateTime.fromJSDate(new Date(r.starts_at)).setZone(tz);
      return { date: s.toISODate()!, minute: s.hour * 60 + s.minute };
    });
    const coverage = coverageFor(people, new Map(Object.entries(cells)), days, bookings);

    // Who is on call this minute — today's rows, whichever week is on screen.
    const todayCtx = days.includes(today) ? ctx : await loadRotaContext(c, access.clinicId, today, today);
    const minute = now.hour * 60 + now.minute;
    const onCallNow: OnCallNow[] = [];
    for (const p of people) {
      const cell = cellFor(p, today, tz, todayCtx);
      const range = cell.onCall?.find((r) => inRanges([r], minute));
      if (range) onCallNow.push({ memberId: p.id, name: p.name, until: range[1] === "23:59" ? "24:00" : range[1] });
    }
    return { people, cells, clinicHours, coverage, onCallNow };
  });

  return (
    <>
      <PageHeader title={team ? t.hr.title : t.hr.myTitle} sub={team ? t.hr.sub : t.hr.mySub} />
      {clock && (
        <div className="mb-4">
          <ClockCard key={clock.state.last?.at ?? "none"} slug={slug} tz={tz} state={clock.state} today={clock.today} ways={clock.ways} photo={clock.photo} />
        </div>
      )}
      {data && (
        <HrClient
          /* A fresh client after every save: the action revalidates this page and its props are the truth. */
          key={`${days[0]}:${Date.now()}`}
          slug={slug}
          tz={tz}
          today={today}
          days={days}
          team={team}
          meId={access.memberId ?? null}
          people={data.people}
          cells={data.cells}
          clinicHours={parseWeeklyHours(data.clinicHours) ?? {}}
          coverage={data.coverage}
          onCallNow={data.onCallNow}
        />
      )}
    </>
  );
}
