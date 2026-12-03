import type { PoolClient } from "pg";
import { DateTime } from "luxon";
import { effectiveHours, hmToMin, parseWeeklyHours, rangesForDay, type WeeklyHours } from "../hours";
import { isOffOn } from "../slots";
import { loadTimeOffBetween } from "../time-off";

/**
 * How full each doctor's diary was: minutes booked over minutes open.
 *
 * Open is the doctor's own hours inside the clinic's (`effectiveHours`, the
 * slot engine's rule), on days the clinic is not closed (`blocked_dates`) and
 * the doctor is not off (0124). Booked is every appointment on the diary that
 * day — attended, missed or still to come, because a slot someone booked and
 * did not use was still not free to sell — capped at what was open, so a
 * double-booked morning reads as full, not as 140%.
 *
 * Worked out day by day in memory: the hours are a small JSON map and a
 * period is at most a few hundred days, which is cheaper and plainer than
 * teaching SQL the clinic's week.
 */

export type DiaryFill = { open: number; booked: number; days: number };

export async function diaryFill(
  c: PoolClient,
  args: { clinicId: string; tz: string; fromDay: string; toDay: string; memberIds?: string[] | null }
): Promise<Map<string, DiaryFill>> {
  const { clinicId, tz } = args;
  const out = new Map<string, DiaryFill>();
  const from = DateTime.fromISO(args.fromDay, { zone: tz }).startOf("day");
  const to = DateTime.fromISO(args.toDay, { zone: tz }).startOf("day");
  if (!(to > from)) return out;

  const [clinic] = (await c.query(`select working_hours, blocked_dates from clinics where id = $1`, [clinicId])).rows;
  const clinicHours: WeeklyHours = parseWeeklyHours(clinic?.working_hours) ?? {};
  const blocked = new Set<string>(Array.isArray(clinic?.blocked_dates) ? (clinic.blocked_dates as string[]) : []);

  const doctors = (
    await c.query(
      `select id, working_hours from clinic_members
        where clinic_id = $1 and role = 'doctor' and ($2::uuid[] is null or id = any($2::uuid[]))`,
      [clinicId, args.memberIds ?? null]
    )
  ).rows.map((r) => ({ id: String(r.id), hours: effectiveHours(clinicHours, parseWeeklyHours(r.working_hours)) }));
  if (!doctors.length) return out;

  const lastDay = to.minus({ days: 1 }).toISODate()!;
  const off = new Map<string, [string, string][]>();
  for (const r of await loadTimeOffBetween(c, clinicId, args.fromDay, lastDay)) {
    off.set(r.member_id, [...(off.get(r.member_id) ?? []), [r.starts_on, r.ends_on]]);
  }

  const booked = new Map<string, number>();
  for (const r of (
    await c.query(
      `select a.doctor_member_id as id, to_char((a.starts_at at time zone $4)::date, 'YYYY-MM-DD') as day,
              sum(extract(epoch from a.ends_at - a.starts_at) / 60)::float8 as minutes
         from appointments a
        where a.clinic_id = $1 and a.starts_at >= $2 and a.starts_at < $3 and a.doctor_member_id is not null
          and a.status not in ('cancelled', 'pending_approval')
        group by 1, 2`,
      [clinicId, from.toUTC().toISO(), to.toUTC().toISO(), tz]
    )
  ).rows) {
    booked.set(`${r.id}|${r.day}`, Number(r.minutes));
  }

  for (const d of doctors) out.set(d.id, { open: 0, booked: 0, days: 0 });
  for (let day = from; day < to; day = day.plus({ days: 1 })) {
    const iso = day.toISODate()!;
    if (blocked.has(iso)) continue;
    for (const d of doctors) {
      if (isOffOn(off.get(d.id), iso)) continue;
      const open = rangesForDay(d.hours, day).reduce((s, [o, cl]) => s + Math.max(0, hmToMin(cl) - hmToMin(o)), 0);
      if (open <= 0) continue;
      const acc = out.get(d.id)!;
      acc.open += open;
      acc.booked += Math.min(open, booked.get(`${d.id}|${iso}`) ?? 0);
      acc.days += 1;
    }
  }
  return out;
}

/** Fill as a whole percent, or null under ten working days (by default) — too few to judge a diary by. */
export function fillPct(f: DiaryFill | undefined, minDays = 10): number | null {
  if (!f || f.days < minDays || f.open <= 0) return null;
  return Math.round((f.booked / f.open) * 100);
}
