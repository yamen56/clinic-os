import { NextResponse } from "next/server";
import { DateTime } from "luxon";
import { withSystem } from "@/lib/db";
import { loadPublicLink, rateLimit, clientIp, linkServiceIds } from "@/lib/booking-public";
import { takePublicSlot, overloaded } from "@/lib/public-guard";
import { computeDayCounts } from "@/lib/slots";

/**
 * How many times are left on each day of the visible strip.
 *
 * The page asks for this once when a service is chosen, then greys out the days
 * with nothing on them and lands the patient on the first day that has
 * something. It is one request for the whole window, not one per day — see
 * `computeDayCounts`.
 */
export async function GET(req: Request, ctx: { params: Promise<{ bslug: string }> }) {
  const { bslug } = await ctx.params;
  // Cheaper per call than the slot scan but wider, so it gets its own bucket.
  if (!rateLimit(`days:${bslug}:${clientIp(req)}`, 60, 10 * 60_000)) {
    return NextResponse.json({ error: "rate_limited" }, { status: 429 });
  }
  const data = await loadPublicLink(bslug);
  if (!data) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const url = new URL(req.url);
  const named = url.searchParams.getAll("serviceId");
  const doctorId = url.searchParams.get("doctorId");
  if (!named.length) return NextResponse.json({ error: "missing" }, { status: 400 });
  // One service, or several on a link that allows it — see linkServiceIds.
  const serviceIds = linkServiceIds(data, named);
  if (!serviceIds) return NextResponse.json({ error: "bad_service" }, { status: 400 });

  const today = DateTime.now().setZone(data.clinic.timezone).startOf("day");
  // Shares the pool allowance with the slot scan — see lib/public-guard. Both
  // are anonymous database work, so both draw on the same fixed budget.
  const lease = takePublicSlot();
  if (!lease) return overloaded();
  try {
    const counts = await withSystem((c) =>
      computeDayCounts(c, {
        clinicId: data.clinic.id,
        tz: data.clinic.timezone,
        clinicHours: data.clinic.working_hours,
        blockedDates: data.clinic.blocked_dates,
        serviceId: serviceIds[0],
        extraServiceIds: serviceIds.slice(1),
        doctorMemberId: doctorId || null,
        minNoticeMin: data.link.min_notice_min,
        granularityMin: data.link.slot_granularity_min,
        linkDoctorIds: data.link.doctor_member_ids,
        online: true,
        fromISO: today.toISODate()!,
        days: Math.min(data.link.max_days_ahead, 60),
      })
    );
    return NextResponse.json({ counts });
  } finally {
    lease.release();
  }
}
