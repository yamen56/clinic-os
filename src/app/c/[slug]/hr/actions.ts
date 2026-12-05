"use server";

import { revalidatePath } from "next/cache";
import { DateTime } from "luxon";
import type { PoolClient } from "pg";
import { z } from "zod";
import { can, requireClinic, type ClinicAccess } from "@/lib/auth";
import { inClinic } from "@/lib/clinic-api";
import { audit } from "@/lib/audit";
import { clinicNow } from "@/lib/dates";
import { hmToMin, parseWeeklyHours, type WeeklyHours } from "@/lib/hours";
import { notifyUser } from "@/lib/notify";
import { NT, asLocale } from "@/lib/notification-text";
import { HOLDS_SLOT } from "@/lib/rooms";
import {
  cellFor,
  cleanRanges,
  loadRotaContext,
  loadRotaPeople,
  rangesText,
  weekStartOf,
  type DayCell,
} from "@/lib/rota";

/*
  The rota's writes (HR, 2026-12-05). Every one is `hr.team`'s — the person
  who runs the rota — and named here rather than left to the page's guard
  (routes and actions name their capability). A module switched off masks
  `hr.team` too, so none of these runs for a clinic without HR.

  Nothing here moves a booking. A doctor given fewer hours or a day off is told
  how many visits now fall outside, and the visits stay for the desk to move —
  the rule days off (0124) already follow.
*/

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const rangeList = z.array(z.tuple([z.string(), z.string()])).max(6);

const daySchema = z.object({
  memberId: z.string().uuid(),
  date: z.string().regex(DAY),
  hours: z.enum(["usual", "work", "off"]),
  ranges: rangeList.default([]),
  onCall: rangeList.nullable().default(null),
  note: z.string().max(120).default(""),
});

export type RotaDayResult = {
  error?: "forbidden" | "invalid" | "invalid_hours" | "past" | "not_found";
  cell?: DayCell;
  /** A doctor's visits that day now outside their hours. They stay booked. */
  clashes?: number;
};

type Member = { id: string; user_id: string; role: string; full_name: string; locale: string | null };

async function memberOf(c: PoolClient, clinicId: string, memberId: string): Promise<Member | undefined> {
  return (
    await c.query(
      `select m.id, m.user_id, m.role, u.full_name, u.locale
         from clinic_members m join users u on u.id = m.user_id
        where m.id = $1 and m.clinic_id = $2 and m.active`,
      [memberId, clinicId]
    )
  ).rows[0];
}

/** A doctor's booked visits on one date that the day no longer covers. */
async function clashesOn(c: PoolClient, access: ClinicAccess, memberId: string, cell: DayCell): Promise<number> {
  const tz = access.clinic.timezone;
  const rows = (
    await c.query(
      `select starts_at, ends_at from appointments
        where clinic_id = $1 and doctor_member_id = $2 and status in ${HOLDS_SLOT}
          and starts_at >= ($3::date)::timestamp at time zone $4
          and starts_at < ($3::date + 1)::timestamp at time zone $4`,
      [access.clinicId, memberId, cell.date, tz]
    )
  ).rows as { starts_at: Date; ends_at: Date }[];
  if (cell.state !== "work") return rows.length;
  return rows.filter((a) => {
    const s = DateTime.fromJSDate(new Date(a.starts_at)).setZone(tz);
    const e = DateTime.fromJSDate(new Date(a.ends_at)).setZone(tz);
    const from = s.hour * 60 + s.minute;
    const to = e.hasSame(s, "day") ? e.hour * 60 + e.minute : 24 * 60;
    return !cell.ranges.some(([a0, b0]) => from >= hmToMin(a0) && to <= hmToMin(b0) + (b0 === "23:59" ? 1 : 0));
  }).length;
}

function dayLabel(dateISO: string, tz: string, locale: "ar" | "en"): string {
  return DateTime.fromISO(dateISO, { zone: tz })
    .setLocale(locale === "ar" ? "ar-JO-u-nu-latn" : "en-GB")
    .toFormat("cccc d LLL");
}

/**
 * One person's one day: their usual hours, different hours, or off — and on
 * call or not, on top. "Usual" deletes the day's row, so the usual week
 * decides again, rather than storing a copy of it that would go stale when
 * the week changes.
 */
export async function saveRotaDayAction(slug: string, input: z.input<typeof daySchema>): Promise<RotaDayResult> {
  const access = await requireClinic(slug);
  if (!can(access, "hr.team")) return { error: "forbidden" };
  const parsed = daySchema.safeParse(input);
  if (!parsed.success) return { error: "invalid" };
  const d = parsed.data;
  const tz = access.clinic.timezone;
  if (!DateTime.fromISO(d.date, { zone: tz }).isValid) return { error: "invalid" };
  if (d.date < clinicNow(tz).toISODate()!) return { error: "past" };

  const ranges = d.hours === "work" ? cleanRanges(d.ranges) : [];
  const onCall = d.onCall ? cleanRanges(d.onCall) : null;
  if (ranges === null || (d.onCall && onCall === null)) return { error: "invalid_hours" };
  const note = d.note.replace(/\s+/g, " ").trim();
  const actor = access.session.user.id;

  const r = await inClinic(access, async (c): Promise<RotaDayResult> => {
    const member = await memberOf(c, access.clinicId, d.memberId);
    if (!member) return { error: "not_found" };

    await c.query(
      `delete from rota_days where clinic_id = $1 and member_id = $2 and on_date = $3::date`,
      [access.clinicId, d.memberId, d.date]
    );
    if (d.hours !== "usual") {
      await c.query(
        `insert into rota_days (clinic_id, member_id, on_date, kind, ranges, note, created_by)
         values ($1, $2, $3::date, $4, $5::jsonb, $6, $7)`,
        [access.clinicId, d.memberId, d.date, d.hours, JSON.stringify(ranges), note, actor]
      );
    }
    if (onCall) {
      await c.query(
        `insert into rota_days (clinic_id, member_id, on_date, kind, ranges, note, created_by)
         values ($1, $2, $3::date, 'on_call', $4::jsonb, $5, $6)`,
        [access.clinicId, d.memberId, d.date, JSON.stringify(onCall), d.hours === "usual" ? note : "", actor]
      );
    }

    const [person] = await loadRotaPeople(c, access.clinicId, d.memberId);
    const ctx = await loadRotaContext(c, access.clinicId, d.date, d.date, d.memberId);
    const cell = cellFor(person, d.date, tz, ctx);
    const clashes = member.role === "doctor" ? await clashesOn(c, access, d.memberId, cell) : 0;

    await audit(c, {
      clinicId: access.clinicId,
      userId: actor,
      impersonatedBy: access.session.impersonatedBy,
      action: "rota.day",
      entity: "clinic_member",
      entityId: d.memberId,
      detail: { date: d.date, hours: d.hours, ranges, onCall, note, clashes },
    });

    if (member.user_id !== actor) {
      const locale = asLocale(member.locale);
      const L = NT[locale];
      const parts = [cell.state === "work" ? rangesText(cell.ranges) : L.rotaOff];
      if (cell.onCall) parts.push(L.rotaOnCall(rangesText(cell.onCall)));
      const week = weekStartOf(DateTime.fromISO(d.date, { zone: tz })).toISODate();
      await notifyUser(c, member.user_id, {
        clinicId: access.clinicId,
        kind: "rota_changed",
        title: L.rotaTitle(dayLabel(d.date, tz, locale)),
        body: parts.join(" · "),
        url: `/c/${slug}/hr?w=${week}`,
      });
    }
    return { cell, clashes };
  });

  if (r.cell) revalidatePath(`/c/${slug}/hr`);
  return r;
}

export type UsualWeekResult = { error?: "forbidden" | "invalid_hours" | "not_found"; usual?: WeeklyHours | null };

/**
 * A person's usual week, from the rota. The same column a doctor edits on My
 * hours and the owner in Settings → Staff, so all three show one week. For a
 * doctor, null is "the clinic's hours"; for anybody else, "no set hours".
 */
export async function saveUsualWeekAction(slug: string, memberId: string, hours: WeeklyHours | null): Promise<UsualWeekResult> {
  const access = await requireClinic(slug);
  if (!can(access, "hr.team")) return { error: "forbidden" };
  if (!z.string().uuid().safeParse(memberId).success) return { error: "not_found" };
  let week: WeeklyHours | null = null;
  if (hours) {
    week = parseWeeklyHours(hours);
    if (!week) return { error: "invalid_hours" };
    if (!Object.values(week).some((d) => d.length)) week = null;
  }
  const actor = access.session.user.id;

  const r = await inClinic(access, async (c): Promise<UsualWeekResult> => {
    const member = await memberOf(c, access.clinicId, memberId);
    if (!member) return { error: "not_found" };
    await c.query(`update clinic_members set working_hours = $3::jsonb where id = $1 and clinic_id = $2`, [
      memberId,
      access.clinicId,
      week ? JSON.stringify(week) : null,
    ]);
    await audit(c, {
      clinicId: access.clinicId,
      userId: actor,
      impersonatedBy: access.session.impersonatedBy,
      action: "rota.week",
      entity: "clinic_member",
      entityId: memberId,
      detail: { hours: week },
    });
    if (member.user_id !== actor) {
      const L = NT[asLocale(member.locale)];
      await notifyUser(c, member.user_id, {
        clinicId: access.clinicId,
        kind: "rota_changed",
        title: L.rotaWeekTitle,
        url: `/c/${slug}/hr`,
      });
    }
    return { usual: week };
  });

  if (!r.error) revalidatePath(`/c/${slug}/hr`);
  return r;
}

/**
 * Last week's changes, a week later: the different hours, the days off and the
 * on-call — a rota that repeats fortnightly-ish without being typed twice.
 * Days already decided this week are left alone, and so are days gone by.
 */
export async function copyLastWeekAction(slug: string, weekStart: string): Promise<{ error?: "forbidden" | "invalid"; copied?: number }> {
  const access = await requireClinic(slug);
  if (!can(access, "hr.team")) return { error: "forbidden" };
  const tz = access.clinic.timezone;
  const start = DAY.test(weekStart) ? DateTime.fromISO(weekStart, { zone: tz }) : null;
  if (!start?.isValid || start.weekday % 7 !== 0) return { error: "invalid" };
  const today = clinicNow(tz).toISODate()!;

  const copied = await inClinic(access, async (c) => {
    const ins = await c.query(
      `insert into rota_days (clinic_id, member_id, on_date, kind, ranges, note, created_by)
       select r.clinic_id, r.member_id, r.on_date + 7, r.kind, r.ranges, r.note, $4
         from rota_days r join clinic_members m on m.id = r.member_id and m.active
        where r.clinic_id = $1 and r.on_date between $2::date - 7 and $2::date - 1
          and r.on_date + 7 >= $3::date
       on conflict do nothing`,
      [access.clinicId, weekStart, today, access.session.user.id]
    );
    const n = ins.rowCount ?? 0;
    if (n) {
      await audit(c, {
        clinicId: access.clinicId,
        userId: access.session.user.id,
        impersonatedBy: access.session.impersonatedBy,
        action: "rota.copy_week",
        entity: "clinic",
        entityId: access.clinicId,
        detail: { weekStart, copied: n },
      });
    }
    return n;
  });

  if (copied) revalidatePath(`/c/${slug}/hr`);
  return { copied };
}
