"use server";

/*
  What is wrong with a time before the desk saves it.

  Staff booking has never refused a doctor's day off or an hour outside their
  week — reception knows things the system does not ("she's coming in for this
  one") — and that stays. What it lacked was saying so: the calendar greyed the
  column, but a time typed into the panel for next month was booked without a
  word, and the desk found out when the doctor did not come in.

  So the panel asks here as the date, time, doctor or length change, and shows
  the answer under the time. Saving is still the desk's call; a clash with
  another patient is still refused on save, and only announced early here.
*/

import { DateTime } from "luxon";
import { can, requireClinic } from "@/lib/auth";
import { inClinic } from "@/lib/clinic-api";
import { dayKey, effectiveHours, isWithinHours, rangesForDay, type WeeklyHours } from "@/lib/hours";
import { HOLDS_SLOT } from "@/lib/rooms";
import { isUuid } from "@/lib/uuid";

export type SlotNotice =
  /** The doctor already has somebody then — refused on save; said now. */
  | { kind: "busy"; with: string }
  /** The doctor's day off (0124). */
  | { kind: "off"; note: string }
  /** The clinic is shut that day: a blocked date, or no opening hours on that weekday. */
  | { kind: "closed" }
  /** The doctor does not work that weekday. */
  | { kind: "not_working" }
  /** Outside the hours of that day — the doctor's within the clinic's, or the clinic's with no doctor. */
  | { kind: "outside"; hours: [string, string][] }
  /** Outside a service's own times that day (0129); `hours` empty when it is not offered that weekday. */
  | { kind: "service_hours"; service: string; serviceAr: string | null; hours: [string, string][] }
  /** Before a service's first day or after its last (0129). */
  | { kind: "service_dates"; service: string; serviceAr: string | null; from: string | null; until: string | null };

export async function slotNoticeAction(
  slug: string,
  input: { doctorMemberId: string | null; startsAt: string; endsAt: string; excludeId?: string | null; serviceIds?: string[] }
): Promise<{ notice: SlotNotice | null }> {
  const access = await requireClinic(slug);
  if (!can(access, "calendar")) return { notice: null };
  const tz = access.clinic.timezone;
  const s = DateTime.fromISO(String(input.startsAt), { zone: "utc" }).setZone(tz);
  const e = DateTime.fromISO(String(input.endsAt), { zone: "utc" }).setZone(tz);
  if (!s.isValid || !e.isValid || e <= s) return { notice: null };
  const doctor = input.doctorMemberId && isUuid(input.doctorMemberId) ? input.doctorMemberId : null;
  const exclude = input.excludeId && isUuid(input.excludeId) ? input.excludeId : null;
  const day = s.toISODate()!;

  return inClinic(access, async (c) => {
    // The rota's word for this doctor on this date (HR, 0136), while the clinic has the module.
    let rotaDay: { kind: "work" | "off"; ranges: [string, string][]; note: string } | undefined;
    if (doctor) {
      const clash = (
        await c.query(
          `select p.full_name from appointments a join patients p on p.id = a.patient_id
            where a.clinic_id = $1 and a.doctor_member_id = $2 and a.status in ${HOLDS_SLOT}
              and a.starts_at < $4 and a.ends_at > $3 and ($5::uuid is null or a.id <> $5)
            limit 1`,
          [access.clinicId, doctor, s.toUTC().toISO(), e.toUTC().toISO(), exclude]
        )
      ).rows[0];
      if (clash) return { notice: { kind: "busy", with: clash.full_name as string } };
      const off = (
        await c.query(
          `select note from doctor_time_off where clinic_id = $1 and member_id = $2 and starts_on <= $3::date and ends_on >= $3::date limit 1`,
          [access.clinicId, doctor, day]
        )
      ).rows[0];
      if (off) return { notice: { kind: "off", note: (off.note as string) ?? "" } };
      if (access.clinic.features.hr) {
        rotaDay = (
          await c.query(
            `select kind, ranges, note from rota_days
              where clinic_id = $1 and member_id = $2 and on_date = $3::date and kind in ('work', 'off') limit 1`,
            [access.clinicId, doctor, day]
          )
        ).rows[0];
        if (rotaDay?.kind === "off") return { notice: { kind: "off", note: rotaDay.note ?? "" } };
      }
    }
    const clinic = (await c.query(`select working_hours, blocked_dates from clinics where id = $1`, [access.clinicId])).rows[0];
    const clinicHours = (clinic?.working_hours ?? {}) as WeeklyHours;
    if (((clinic?.blocked_dates ?? []) as string[]).includes(day) || !rangesForDay(clinicHours, s).length) return { notice: { kind: "closed" } };
    let hours = clinicHours;
    if (doctor) {
      const m = (await c.query(`select working_hours from clinic_members where id = $1 and clinic_id = $2`, [doctor, access.clinicId])).rows[0];
      hours = rotaDay
        ? effectiveHours(clinicHours, { [dayKey(s)]: rotaDay.ranges })
        : effectiveHours(clinicHours, (m?.working_hours ?? null) as WeeklyHours | null);
      if (!rangesForDay(hours, s).length) return { notice: { kind: "not_working" } };
    }
    if (!isWithinHours(hours, s, e)) return { notice: { kind: "outside", hours: rangesForDay(hours, s) } };

    /*
      The services' own times (0129): a consultation the clinic keeps to 10–12.
      Said after the clinic's and the doctor's, which are the bigger news; like
      them, a warning — the desk may still book.
    */
    const serviceIds = (Array.isArray(input.serviceIds) ? input.serviceIds : []).filter((x) => isUuid(x)).slice(0, 8);
    if (serviceIds.length) {
      const rows = (
        await c.query(
          `select id, name, name_ar, online_hours, online_from::text as online_from, online_until::text as online_until
             from services where clinic_id = $1 and id = any($2::uuid[])
              and (online_hours is not null or online_from is not null or online_until is not null)`,
          [access.clinicId, serviceIds]
        )
      ).rows as { id: string; name: string; name_ar: string | null; online_hours: WeeklyHours | null; online_from: string | null; online_until: string | null }[];
      for (const id of serviceIds) {
        const r = rows.find((x) => x.id === id);
        if (!r) continue;
        if ((r.online_from && day < r.online_from) || (r.online_until && day > r.online_until)) {
          return { notice: { kind: "service_dates", service: r.name, serviceAr: r.name_ar, from: r.online_from, until: r.online_until } };
        }
        if (r.online_hours && !isWithinHours(r.online_hours, s, e)) {
          return { notice: { kind: "service_hours", service: r.name, serviceAr: r.name_ar, hours: rangesForDay(r.online_hours, s) } };
        }
      }
    }
    return { notice: null };
  });
}
