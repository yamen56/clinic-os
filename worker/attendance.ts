import { DateTime } from "luxon";
import type { PoolClient } from "pg";
import { withSystem } from "./db";
import { licensed } from "./features";
import { cellFor, loadRotaContext, type Range } from "../src/lib/rota";
import { hmToMin } from "../src/lib/hours";
import { applyFixes, needsLook, type Punch } from "../src/lib/attendance/day";
import {
  daysFor,
  loadActivity,
  loadAttendancePeople,
  loadAttendanceSettings,
  loadFixes,
  loadPunches,
} from "../src/lib/attendance/load";
import { notifyUser } from "../src/lib/notify";
import { deleteFiles } from "../src/lib/storage";
import { NT, asLocale } from "../src/lib/notification-text";

/*
  Attendance in the background (HR step 2, 2026-12-05). Its own module, like
  stock-alerts.ts: the scheduler reaches the WhatsApp sessions, and the QA
  script that runs this pass must not load Baileys.

  Every five minutes, for each clinic that has the HR module and has turned
  attendance on, for each person expected to clock in:

    - their hours started a quarter of an hour ago and they have not clocked
      in: told once, on their phone;
    - their hours ended half an hour ago and they are still clocked in: told once;
    - four hours after that, still in: clocked out by the clinic, at the end of
      their hours, and the punch marked to be looked at. A day left open would
      otherwise count every hour until the next morning.

  Each message is claimed by its dedupe key, so a second worker, a restart or
  the next tick never sends it twice.
*/

const NUDGE_AFTER_MIN = 15;
const NUDGE_WINDOW_MIN = 120;
const OUT_NUDGE_AFTER_MIN = 30;
const AUTO_OUT_AFTER_MIN = 240;
/** With no hours to end at, a clock-in this old is closed anyway. */
const AUTO_OUT_NO_HOURS_MIN = 16 * 60;

const ATTENDANCE_ON = `coalesce((cl.attendance->>'on')::boolean, false)`;

const rangeMin = (r: Range) => [hmToMin(r[0]), hmToMin(r[1]) + (r[1] === "23:59" ? 1 : 0)] as const;

export async function attendanceWatch(opts: { force?: boolean; now?: DateTime } = {}) {
  if (!opts.force && new Date().getUTCMinutes() % 5 !== 0) return;
  await withSystem(async (c) => {
    const clinics = (
      await c.query(`select cl.id, cl.slug, cl.timezone from clinics cl where ${licensed("hr")} and ${ATTENDANCE_ON}`)
    ).rows as { id: string; slug: string; timezone: string }[];
    for (const clinic of clinics) {
      try {
        await watchClinic(c, clinic, opts.now);
      } catch (e) {
        console.error(`[attendance ${clinic.slug}]`, (e as Error).message);
      }
    }
  });
}

async function watchClinic(c: PoolClient, clinic: { id: string; slug: string; timezone: string }, at?: DateTime) {
  const tz = clinic.timezone;
  const now = (at ?? DateTime.now()).setZone(tz);
  const today = now.toISODate()!;
  const yesterday = now.minus({ days: 1 }).toISODate()!;
  const settings = await loadAttendanceSettings(c, clinic.id);
  if (!settings.on) return;

  const people = (await loadAttendancePeople(c, clinic.id)).filter((p) => p.mustClock);
  if (!people.length) return;
  const ctx = await loadRotaContext(c, clinic.id, yesterday, today);
  const punches = await loadPunches(c, clinic.id, yesterday, today, tz);
  const fixes = await loadFixes(c, clinic.id, yesterday, today, tz);
  const users = await c.query(`select id, locale from users where id = any($1::uuid[])`, [people.map((p) => p.userId)]);
  const localeOf = new Map((users.rows as { id: string; locale: string | null }[]).map((u) => [u.id, asLocale(u.locale)]));
  const url = `/c/${clinic.slug}/hr`;

  for (const p of people) {
    const L = NT[localeOf.get(p.userId) ?? "ar"];
    const mine = applyFixes(
      punches.filter((x) => x.member_id === p.id),
      fixes.filter((f) => f.member_id === p.id)
    ).filter((x) => !x.voided);
    const last: Punch | undefined = mine[mine.length - 1];
    const dayOf = (iso: string) => DateTime.fromISO(iso).setZone(tz);

    // Still in, from today or yesterday.
    if (last?.kind === "in") {
      const inAt = dayOf(last.at);
      const inDate = inAt.toISODate()!;
      const cell = cellFor(p, inDate, tz, ctx);
      const inMin = inAt.hour * 60 + inAt.minute;
      // The end of the stretch they clocked into, or of the day's last one.
      const ends = cell.state === "work" ? cell.ranges.map(rangeMin).filter(([, e]) => e > inMin) : [];
      const endMin = ends.length ? ends[ends.length - 1][1] : null;
      const end = endMin !== null ? DateTime.fromISO(inDate, { zone: tz }).startOf("day").plus({ minutes: endMin }) : null;
      const since = (d: DateTime) => now.diff(d, "minutes").minutes;

      if (end && since(end) >= AUTO_OUT_AFTER_MIN) {
        await autoOut(c, clinic.id, p.id, last, end.toJSDate());
        await notifyUser(c, p.userId, { clinicId: clinic.id, kind: "attendance_nudge", title: L.attAutoOut, body: L.attAutoOutBody, url, dedupeKey: `att-auto:${last.id}` });
      } else if (!end && since(inAt) >= AUTO_OUT_NO_HOURS_MIN) {
        // No hours to end at: the last thing they did in the app, or the clock-in itself.
        const act = (await loadActivity(c, clinic.id, [p.userId], inDate, today, tz)).get(p.userId);
        const lastSeen = [...(act?.values() ?? [])].map((a) => a.last).filter((x) => x > last.at).sort().pop();
        await autoOut(c, clinic.id, p.id, last, new Date(lastSeen ?? last.at));
        await notifyUser(c, p.userId, { clinicId: clinic.id, kind: "attendance_nudge", title: L.attAutoOut, body: L.attAutoOutBody, url, dedupeKey: `att-auto:${last.id}` });
      } else if (end && since(end) >= OUT_NUDGE_AFTER_MIN && since(end) < OUT_NUDGE_AFTER_MIN + NUDGE_WINDOW_MIN) {
        await notifyUser(c, p.userId, {
          clinicId: clinic.id,
          kind: "attendance_nudge",
          title: L.attNudgeOut(end.toFormat("HH:mm")),
          body: L.attNudgeBody,
          url,
          dedupeKey: `att-out:${last.id}`,
        });
      }
      continue;
    }

    // Not in yet: each of today's stretches, a quarter of an hour after it starts.
    const cell = cellFor(p, today, tz, ctx);
    if (cell.state !== "work") continue;
    const nowMin = now.hour * 60 + now.minute;
    const todays = mine.filter((x) => dayOf(x.at).toISODate() === today);
    for (const r of cell.ranges) {
      const [s, e] = rangeMin(r);
      const late = nowMin - s;
      if (late < Math.max(NUDGE_AFTER_MIN, settings.graceMin) || late >= NUDGE_WINDOW_MIN || nowMin >= e) continue;
      // Clocked in for this stretch already (an hour early counts).
      const covered = todays.some((x) => {
        const m = dayOf(x.at).hour * 60 + dayOf(x.at).minute;
        return x.kind === "in" && m >= s - 60 && m < e;
      });
      if (covered) continue;
      await notifyUser(c, p.userId, {
        clinicId: clinic.id,
        kind: "attendance_nudge",
        title: L.attNudgeIn(r[0]),
        body: L.attNudgeBody,
        url,
        dedupeKey: `att-in:${p.id}:${today}:${r[0]}`,
      });
    }
  }
}

/** The clinic closing a day nobody closed. Once per clock-in, whichever worker gets there first. */
async function autoOut(c: PoolClient, clinicId: string, memberId: string, inPunch: Punch, at: Date) {
  const claimed = await c.query(
    `insert into jobs (clinic_id, kind, payload, status, dedupe_key)
     values ($1, 'attendance_auto_out', $2, 'done', $3)
     on conflict (dedupe_key) do nothing returning id`,
    [clinicId, JSON.stringify({ memberId, in: inPunch.id }), `att-auto-out:${inPunch.id}`]
  );
  if (!claimed.rowCount) return;
  const when = at.getTime() < new Date(inPunch.at).getTime() ? new Date(inPunch.at) : at;
  await c.query(
    `insert into attendance_punches (clinic_id, member_id, kind, at, way, confidence, reasons, evidence)
     values ($1, $2, 'out', $3, 'auto', 'check', '{auto_out}', $4::jsonb)`,
    [clinicId, memberId, when, JSON.stringify({ for: inPunch.id })]
  );
}

/**
 * The end-of-day line for whoever runs the team: how many were late, absent,
 * or need a look today. Null when the clinic has no attendance, or nothing to say.
 */
export async function attendanceDayCounts(
  c: PoolClient,
  clinicId: string,
  tz: string
): Promise<{ late: number; absent: number; look: number } | null> {
  const lic = await c.query(`select 1 from clinics cl where cl.id = $1 and ${licensed("hr")} and ${ATTENDANCE_ON}`, [clinicId]);
  if (!lic.rowCount) return null;
  const settings = await loadAttendanceSettings(c, clinicId);
  const now = DateTime.now().setZone(tz);
  const today = now.toISODate()!;
  const people = (await loadAttendancePeople(c, clinicId)).filter((p) => p.mustClock);
  if (!people.length) return null;
  const ctx = await loadRotaContext(c, clinicId, today, today);
  const punches = await loadPunches(c, clinicId, today, today, tz);
  const fixes = await loadFixes(c, clinicId, today, today, tz);
  const activity = await loadActivity(c, clinicId, people.map((p) => p.userId), today, today, tz);
  const out = { late: 0, absent: 0, look: 0 };
  for (const p of people) {
    const [d] = daysFor({ person: p, dates: [today], tz, ctx, punches, fixes, activity: activity.get(p.userId), settings, now });
    if (d.lateMin) out.late++;
    if (d.status === "absent") out.absent++;
    if (needsLook(d)) out.look++;
  }
  return out.late || out.absent || out.look ? out : null;
}

/** How long the photo safeguard's pictures are kept (0138). */
export const ATTENDANCE_PHOTO_DAYS = 60;
let lastPhotoPurge = 0;

/**
 * Deletes clock-in photos older than 60 days (HR step 3a): the bytes from
 * storage first, then `purged_at` on the row — the punch itself never changes,
 * and the row says a photo was taken and when it went. Whether or not the
 * clinic still has the module or the photo setting on: a promise to keep them
 * 60 days is a promise not to keep them longer. Hourly, at most 500 a run.
 */
export async function purgeAttendancePhotos(opts: { force?: boolean } = {}): Promise<number> {
  if (!opts.force && Date.now() - lastPhotoPurge < 60 * 60_000) return 0;
  lastPhotoPurge = Date.now();
  const due = await withSystem(
    async (c) =>
      (
        await c.query<{ punch_id: string; storage_path: string }>(
          `select punch_id, storage_path from attendance_photos
            where purged_at is null and created_at < now() - make_interval(days => $1)
            order by created_at
            limit 500`,
          [ATTENDANCE_PHOTO_DAYS]
        )
      ).rows
  );
  if (!due.length) return 0;
  try {
    await deleteFiles(due.map((p) => p.storage_path));
  } catch (e) {
    console.error("[attendance] storage refused the photo purge:", (e as Error).message);
    return 0;
  }
  const done = await withSystem(
    async (c) =>
      (await c.query(`update attendance_photos set purged_at = now() where punch_id = any($1::uuid[]) and purged_at is null`, [due.map((p) => p.punch_id)]))
        .rowCount ?? 0
  );
  if (done) console.log(`[attendance] deleted ${done} clock-in photo(s) past ${ATTENDANCE_PHOTO_DAYS} days`);
  return done;
}
