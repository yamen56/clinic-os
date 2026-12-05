"use server";

import { randomBytes } from "node:crypto";
import { cookies, headers } from "next/headers";
import { revalidatePath } from "next/cache";
import { DateTime } from "luxon";
import type { PoolClient } from "pg";
import { z } from "zod";
import { can, requireClinic, type ClinicAccess } from "@/lib/auth";
import { inClinic } from "@/lib/clinic-api";
import { audit } from "@/lib/audit";
import { clinicNow } from "@/lib/dates";
import { notifyUser } from "@/lib/notify";
import { NT, asLocale } from "@/lib/notification-text";
import { ipFromHeaders, trimUserAgent } from "@/lib/request-meta";
import { cleanFix, judgeDesk, judgePhone, type Confidence, type Judgement, type Reason } from "@/lib/attendance/evidence";
import { decodePhoto, lastCountedKind, lockMemberPunches, recordPunch, tellTeamAboutPunch } from "@/lib/attendance/punch";
import { SCREEN_COOKIE, digitsMatch, hashScreenToken, newScreenSecret, newScreenToken, tokenMatches } from "@/lib/attendance/desk-code";
import { rateLimitShared } from "@/lib/rate-limit-shared";
import {
  loadAttendanceSettings,
  monthLocked,
  networkKey,
  onClinicNetwork,
  teamRunners,
} from "@/lib/attendance/load";
import { GRACE_CHOICES, RADIUS_CHOICES, clockingOpen, parseAttendance, type ClockMode } from "@/lib/attendance/settings";

/*
  Attendance writes (HR step 2, 2026-12-05).

  Clocking in is everybody's own (`hr`) while the owner has turned attendance
  on with a way chosen. Looking after everybody's — accepting a doubtful punch,
  approving a correction, marking somebody in with a reason, locking a month —
  is `hr.team`'s. Where the clinic stands, its networks and who clocks in are
  the owner's terms: `settings.staff`, which already decides who manages staff.

  Nobody decides their own correction unless they own the clinic: a manager
  marking themselves in would be the plain button again.
*/

const DEVICE_COOKIE = "cos_clockdev";
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const HM = /^([01]\d|2[0-3]):[0-5]\d$/;

type Err = "forbidden" | "off" | "invalid" | "locked" | "not_found" | "notice" | "already_in" | "not_in" | "own" | "decided";

async function nameOf(c: PoolClient, clinicId: string, memberId: string): Promise<{ name: string; userId: string; locale: string } | null> {
  const r = await c.query(
    `select u.full_name, u.id, u.locale from clinic_members m join users u on u.id = m.user_id where m.id = $1 and m.clinic_id = $2`,
    [memberId, clinicId]
  );
  const x = r.rows[0];
  return x ? { name: x.full_name, userId: x.id, locale: x.locale ?? "ar" } : null;
}

/** Tell whoever runs the team, apart from the person it is about. */
async function tellTeam(
  c: PoolClient,
  access: ClinicAccess,
  aboutUserId: string,
  make: (L: (typeof NT)["ar"]) => { title: string; body?: string },
  url: string,
  dedupeKey?: string
) {
  for (const m of await teamRunners(c, access.clinicId)) {
    if (m.userId === aboutUserId) continue;
    const L = NT[asLocale(m.locale)];
    const n = make(L);
    await notifyUser(c, m.userId, { clinicId: access.clinicId, kind: "attendance_team", title: n.title, body: n.body, url, dedupeKey });
  }
}

/* ================================================================ clock */

const clockSchema = z.object({
  kind: z.enum(["in", "out"]),
  fix: z.unknown().optional(),
  /** They read what is recorded, on their first clock-in. */
  noticeOk: z.boolean().optional(),
  /** The reception screen's code: scanned (screen + token) or typed (four digits). */
  desk: z
    .object({ screen: z.string().uuid().optional(), token: z.string().max(40).optional(), digits: z.string().max(8).optional() })
    .optional(),
  /** The photo safeguard: a JPEG data URL from the front camera. */
  photo: z.string().max(900_000).optional(),
});

export type ClockResult = { error?: Err | "bad_code" | "too_many"; confidence?: Confidence; reasons?: Reason[]; at?: string };

/**
 * Clocking in or out from the person's own phone: by where it is (the phone
 * way), or by the reception screen's code (the desk way) — whichever the owner
 * turned on. The server decides how far to believe it; the page never does.
 */
export async function clockAction(slug: string, input: z.input<typeof clockSchema>): Promise<ClockResult> {
  const access = await requireClinic(slug);
  if (!can(access, "hr") || !access.memberId || access.isImpersonating) return { error: "forbidden" };
  const parsed = clockSchema.safeParse(input);
  if (!parsed.success) return { error: "invalid" };
  const { kind, noticeOk, desk } = parsed.data;
  const fix = cleanFix(parsed.data.fix);
  const photo = parsed.data.photo ? decodePhoto(parsed.data.photo) : null;
  if (parsed.data.photo && !photo) return { error: "invalid" };
  const memberId = access.memberId;
  const byCode = !!desk && (!!desk.token || !!desk.digits);

  // Four typed digits are guessable: a few tries, then a wait.
  if (desk?.digits && !(await rateLimitShared(`deskcode:${access.session.user.id}`, 6, 10 * 60_000))) return { error: "too_many" };

  const h = await headers();
  const ip = ipFromHeaders(h);
  const ua = trimUserAgent(h.get("user-agent"));
  const jar = await cookies();
  let device = jar.get(DEVICE_COOKIE)?.value ?? "";
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(device)) {
    device = randomBytes(18).toString("base64url");
    jar.set(DEVICE_COOKIE, device, { httpOnly: true, secure: true, sameSite: "lax", path: "/", maxAge: 60 * 60 * 24 * 730 });
  }
  const tz = access.clinic.timezone;
  const today = clinicNow(tz).toISODate()!;

  const r = await inClinic(access, async (c): Promise<ClockResult> => {
    const settings = await loadAttendanceSettings(c, access.clinicId);
    if (!clockingOpen(settings)) return { error: "off" };
    if (byCode ? !settings.ways.includes("desk") : !settings.ways.includes("phone")) return { error: "off" };

    await lockMemberPunches(c, memberId);

    const me = (await c.query(`select attendance_notice_at from clinic_members where id = $1`, [memberId])).rows[0];
    if (!me?.attendance_notice_at) {
      if (!noticeOk) return { error: "notice" };
      await c.query(`update clinic_members set attendance_notice_at = now() where id = $1 and attendance_notice_at is null`, [memberId]);
    }

    const last = await lastCountedKind(c, access.clinicId, memberId);
    if (kind === "in" && last === "in") return { error: "already_in" };
    if (kind === "out" && last !== "in") return { error: "not_in" };

    const network = await onClinicNetwork(c, access.clinicId, ip);
    if (network) await c.query(`update clinic_networks set last_seen_at = now() where id = $1`, [network]);
    const shared = (
      await c.query(
        `select 1 from attendance_punches
          where clinic_id = $1 and member_id <> $2 and evidence->>'device' = $3
            and at >= ($4::date)::timestamp at time zone $5 limit 1`,
        [access.clinicId, memberId, device, today, tz]
      )
    ).rowCount! > 0;
    const photoState = { required: settings.photo, taken: !!photo };

    let j: Judgement;
    let evidence: Record<string, unknown>;
    if (byCode) {
      const screens = (
        await c.query(`select id, secret, last_ip from attendance_screens where clinic_id = $1 and revoked_at is null`, [access.clinicId])
      ).rows as { id: string; secret: string; last_ip: string | null }[];
      const screen = desk!.token
        ? screens.find((x) => x.id === desk!.screen && tokenMatches(x.secret, desk!.token!))
        : screens.find((x) => digitsMatch(x.secret, desk!.digits!));
      if (!screen) return { error: "bad_code" };
      // On the clinic's internet: one of its networks, or the address the screen itself is on.
      const sameAsScreen = !!ip && !!screen.last_ip && networkKey(ip) === networkKey(screen.last_ip);
      j = judgeDesk({ onNetwork: !!network || sameAsScreen, sharedDevice: shared, photo: photoState });
      evidence = { device, screen: screen.id, code: desk!.token ? "scan" : "typed", ...(network ? { network } : {}) };
    } else {
      j = judgePhone({
        fix,
        clinic: { lat: settings.lat, lng: settings.lng, radiusM: settings.radiusM },
        onNetwork: !!network,
        sharedDevice: shared,
        photo: photoState,
      });
      evidence = {
        device,
        ...(fix ? { lat: fix.lat, lng: fix.lng, accuracy: Math.round(fix.accuracy) } : {}),
        ...(j.distanceM !== null ? { distanceM: j.distanceM } : {}),
        ...(network ? { network } : {}),
      };
    }

    const punch = await recordPunch(c, {
      clinicId: access.clinicId,
      memberId,
      kind,
      way: byCode ? "desk" : "phone",
      judgement: j,
      evidence,
      ip,
      userAgent: ua,
      createdBy: access.session.user.id,
      photo,
    });
    if (j.confidence === "check") {
      await tellTeamAboutPunch(c, { clinicId: access.clinicId, slug, punchId: punch.id, kind, name: access.session.user.fullName, aboutUserId: access.session.user.id });
    }
    return { confidence: j.confidence, reasons: j.reasons, at: new Date(punch.at).toISOString() };
  });

  if (!r.error) {
    revalidatePath(`/c/${slug}/hr`);
    revalidatePath(`/c/${slug}/hr/attendance`);
  }
  return r;
}

/* ================================================================ fixes */

const askSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("add"),
    punchKind: z.enum(["in", "out"]),
    date: z.string().regex(DAY),
    time: z.string().regex(HM),
    reason: z.string().trim().min(2).max(300),
  }),
  z.object({ kind: z.literal("void"), punchId: z.string().uuid(), reason: z.string().trim().min(2).max(300) }),
]);

/** The instant a clinic date and time name, or null when it is in the future. */
function instant(date: string, time: string, tz: string): Date | null {
  const d = DateTime.fromISO(`${date}T${time}`, { zone: tz });
  if (!d.isValid || d > DateTime.now().plus({ minutes: 1 })) return null;
  return d.toJSDate();
}

async function punchOf(c: PoolClient, clinicId: string, punchId: string) {
  return (
    await c.query(`select id, member_id, at from attendance_punches where id = $1 and clinic_id = $2`, [punchId, clinicId])
  ).rows[0] as { id: string; member_id: string; at: Date } | undefined;
}

/** Somebody asking for their own day to be put right: a punch they forgot, or one that should not count. */
export async function askFixAction(slug: string, input: z.input<typeof askSchema>): Promise<{ error?: Err }> {
  const access = await requireClinic(slug);
  if (!can(access, "hr") || !access.memberId || access.isImpersonating) return { error: "forbidden" };
  const parsed = askSchema.safeParse(input);
  if (!parsed.success) return { error: "invalid" };
  const d = parsed.data;
  const tz = access.clinic.timezone;
  const memberId = access.memberId;

  const r = await inClinic(access, async (c): Promise<{ error?: Err }> => {
    const settings = await loadAttendanceSettings(c, access.clinicId);
    if (!settings.on) return { error: "off" };
    let at: Date | null = null;
    let punchId: string | null = null;
    if (d.kind === "add") {
      at = instant(d.date, d.time, tz);
      if (!at) return { error: "invalid" };
    } else {
      const p = await punchOf(c, access.clinicId, d.punchId);
      if (!p || p.member_id !== memberId) return { error: "not_found" };
      punchId = p.id;
      at = p.at;
    }
    if (await monthLocked(c, access.clinicId, DateTime.fromJSDate(at).setZone(tz).toISODate()!)) return { error: "locked" };

    const ins = await c.query(
      `insert into attendance_fixes (clinic_id, member_id, kind, punch_kind, at, punch_id, reason, asked_by)
       values ($1, $2, $3, $4, $5, $6, $7, $8) returning id`,
      [access.clinicId, memberId, d.kind, d.kind === "add" ? d.punchKind : null, d.kind === "add" ? at : null, punchId, d.reason, access.session.user.id]
    );
    await audit(c, {
      clinicId: access.clinicId,
      userId: access.session.user.id,
      impersonatedBy: access.session.impersonatedBy,
      action: "attendance.fix_ask",
      entity: "clinic_member",
      entityId: memberId,
      detail: { fixId: ins.rows[0].id, kind: d.kind, at: at.toISOString(), reason: d.reason },
    });
    const name = access.session.user.fullName;
    await tellTeam(c, access, access.session.user.id, (L) => ({ title: L.attFixAsked(name), body: d.reason }), `/c/${slug}/hr/attendance`);
    return {};
  });
  if (!r.error) revalidatePath(`/c/${slug}/hr/attendance`, "layout");
  return r;
}

/** Approve or turn down a correction somebody asked for. */
export async function decideFixAction(slug: string, fixId: string, approve: boolean, note = ""): Promise<{ error?: Err }> {
  const access = await requireClinic(slug);
  if (!can(access, "hr.team")) return { error: "forbidden" };
  if (!z.string().uuid().safeParse(fixId).success) return { error: "not_found" };
  const cleanNote = note.replace(/\s+/g, " ").trim().slice(0, 300);
  const tz = access.clinic.timezone;

  const r = await inClinic(access, async (c): Promise<{ error?: Err }> => {
    const f = (
      await c.query(
        `select f.id, f.member_id, f.status, f.asked_by, coalesce(f.at, p.at) as day_at
           from attendance_fixes f left join attendance_punches p on p.id = f.punch_id
          where f.id = $1 and f.clinic_id = $2 for update of f`,
        [fixId, access.clinicId]
      )
    ).rows[0] as { id: string; member_id: string; status: string; asked_by: string | null; day_at: Date } | undefined;
    if (!f) return { error: "not_found" };
    if (f.status !== "pending") return { error: "decided" };
    if (f.member_id === access.memberId && !access.isOwner) return { error: "own" };
    if (await monthLocked(c, access.clinicId, DateTime.fromJSDate(new Date(f.day_at)).setZone(tz).toISODate()!)) return { error: "locked" };

    await c.query(
      `update attendance_fixes set status = $2, decided_by = $3, decided_at = now(), decision_note = $4 where id = $1`,
      [fixId, approve ? "approved" : "rejected", access.session.user.id, cleanNote]
    );
    await audit(c, {
      clinicId: access.clinicId,
      userId: access.session.user.id,
      impersonatedBy: access.session.impersonatedBy,
      action: "attendance.fix_decide",
      entity: "clinic_member",
      entityId: f.member_id,
      detail: { fixId, approved: approve, note: cleanNote },
    });
    if (f.asked_by && f.asked_by !== access.session.user.id) {
      const who = await nameOf(c, access.clinicId, f.member_id);
      const L = NT[asLocale(who?.locale)];
      await notifyUser(c, f.asked_by, {
        clinicId: access.clinicId,
        kind: "attendance_fix_decided",
        title: approve ? L.attFixApproved : L.attFixRejected,
        body: cleanNote || undefined,
        url: `/c/${slug}/hr/attendance`,
      });
    }
    return {};
  });
  if (!r.error) revalidatePath(`/c/${slug}/hr/attendance`, "layout");
  return r;
}

const markSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("add"),
    memberId: z.string().uuid(),
    punchKind: z.enum(["in", "out"]),
    date: z.string().regex(DAY),
    time: z.string().regex(HM),
    reason: z.string().trim().min(2).max(300),
  }),
  z.object({ kind: z.enum(["void", "accept"]), punchId: z.string().uuid(), reason: z.string().trim().max(300).default("") }),
]);

/**
 * Whoever runs the team putting a day right themselves: marking somebody in or
 * out with a reason, setting a punch aside, or accepting a doubtful one. Stored
 * as an approved fix, so the punches underneath stay as they were and the
 * Activity log says who did it.
 */
export async function markAction(slug: string, input: z.input<typeof markSchema>): Promise<{ error?: Err }> {
  const access = await requireClinic(slug);
  if (!can(access, "hr.team")) return { error: "forbidden" };
  const parsed = markSchema.safeParse(input);
  if (!parsed.success) return { error: "invalid" };
  const d = parsed.data;
  const tz = access.clinic.timezone;

  const r = await inClinic(access, async (c): Promise<{ error?: Err }> => {
    let memberId: string;
    let at: Date;
    let punchId: string | null = null;
    if (d.kind === "add") {
      const a = instant(d.date, d.time, tz);
      if (!a) return { error: "invalid" };
      const m = await c.query(`select 1 from clinic_members where id = $1 and clinic_id = $2`, [d.memberId, access.clinicId]);
      if (!m.rowCount) return { error: "not_found" };
      memberId = d.memberId;
      at = a;
    } else {
      const p = await punchOf(c, access.clinicId, d.punchId);
      if (!p) return { error: "not_found" };
      memberId = p.member_id;
      at = p.at;
      punchId = p.id;
      const done = await c.query(
        `select 1 from attendance_fixes where punch_id = $1 and kind in ('void', 'accept') and status = 'approved'`,
        [p.id]
      );
      if (done.rowCount) return { error: "decided" };
    }
    if (memberId === access.memberId && !access.isOwner) return { error: "own" };
    if (await monthLocked(c, access.clinicId, DateTime.fromJSDate(at).setZone(tz).toISODate()!)) return { error: "locked" };

    const ins = await c.query(
      `insert into attendance_fixes (clinic_id, member_id, kind, punch_kind, at, punch_id, reason, status, asked_by, decided_by, decided_at)
       values ($1, $2, $3, $4, $5, $6, $7, 'approved', $8, $8, now()) returning id`,
      [access.clinicId, memberId, d.kind, d.kind === "add" ? d.punchKind : null, d.kind === "add" ? at : null, punchId, d.reason, access.session.user.id]
    );
    // An open request about the same punch is answered by this.
    if (punchId) {
      await c.query(
        `update attendance_fixes set status = 'approved', decided_by = $2, decided_at = now()
          where punch_id = $1 and status = 'pending' and kind = $3`,
        [punchId, access.session.user.id, d.kind]
      );
    }
    await audit(c, {
      clinicId: access.clinicId,
      userId: access.session.user.id,
      impersonatedBy: access.session.impersonatedBy,
      action: "attendance.mark",
      entity: "clinic_member",
      entityId: memberId,
      detail: { fixId: ins.rows[0].id, kind: d.kind, at: at.toISOString(), reason: d.reason },
    });
    return {};
  });
  if (!r.error) revalidatePath(`/c/${slug}/hr/attendance`, "layout");
  return r;
}

/** Lock a finished month for payroll, or open it again. */
export async function lockMonthAction(slug: string, month: string, lock: boolean): Promise<{ error?: Err }> {
  const access = await requireClinic(slug);
  if (!can(access, "hr.team")) return { error: "forbidden" };
  if (!/^\d{4}-\d{2}$/.test(month)) return { error: "invalid" };
  const tz = access.clinic.timezone;
  const first = DateTime.fromISO(`${month}-01`, { zone: tz });
  if (!first.isValid) return { error: "invalid" };
  // Only a month that has ended: this one is still being worked.
  if (lock && first.plus({ months: 1 }) > clinicNow(tz)) return { error: "invalid" };

  await inClinic(access, async (c) => {
    if (lock) {
      await c.query(
        `insert into attendance_months (clinic_id, month, locked_by) values ($1, $2::date, $3) on conflict do nothing`,
        [access.clinicId, first.toISODate(), access.session.user.id]
      );
    } else {
      await c.query(`delete from attendance_months where clinic_id = $1 and month = $2::date`, [access.clinicId, first.toISODate()]);
    }
    await audit(c, {
      clinicId: access.clinicId,
      userId: access.session.user.id,
      impersonatedBy: access.session.impersonatedBy,
      action: lock ? "attendance.lock" : "attendance.unlock",
      entity: "clinic",
      entityId: access.clinicId,
      detail: { month },
    });
  });
  revalidatePath(`/c/${slug}/hr/attendance`, "layout");
  return {};
}

/* ============================================================== settings */

const settingsSchema = z.object({
  on: z.boolean(),
  ways: z.array(z.enum(["phone", "desk", "kiosk"])).max(3),
  graceMin: z.number().int().refine((n) => (GRACE_CHOICES as readonly number[]).includes(n)),
  radiusM: z.number().int().refine((n) => (RADIUS_CHOICES as readonly number[]).includes(n)),
  lat: z.number().min(-90).max(90).nullable(),
  lng: z.number().min(-180).max(180).nullable(),
  photo: z.boolean(),
});

/** The owner's terms: whether attendance is on, how people clock in, where the clinic is. */
export async function saveAttendanceSettingsAction(slug: string, input: z.input<typeof settingsSchema>): Promise<{ error?: Err }> {
  const access = await requireClinic(slug);
  if (!can(access, "settings.staff") || !can(access, "hr")) return { error: "forbidden" };
  const parsed = settingsSchema.safeParse(input);
  if (!parsed.success) return { error: "invalid" };
  const next = parseAttendance(parsed.data);

  await inClinic(access, async (c) => {
    const before = await loadAttendanceSettings(c, access.clinicId);
    await c.query(`update clinics set attendance = $2::jsonb where id = $1`, [access.clinicId, JSON.stringify(next)]);
    await audit(c, {
      clinicId: access.clinicId,
      userId: access.session.user.id,
      impersonatedBy: access.session.impersonatedBy,
      action: "attendance.settings",
      entity: "clinic",
      entityId: access.clinicId,
      detail: { before, after: next },
    });
  });
  revalidatePath(`/c/${slug}/hr`, "layout");
  return {};
}

/**
 * The network this request came from, added as the clinic's. No revalidation:
 * the settings screen holds its own unsaved form, and a fresh render would
 * throw it away — the list is updated where it was pressed.
 */
export async function addNetworkAction(slug: string, label: string): Promise<{ error?: Err | "no_ip" | "exists"; ip?: string; id?: string }> {
  const access = await requireClinic(slug);
  if (!can(access, "settings.staff") || !can(access, "hr")) return { error: "forbidden" };
  const ip = ipFromHeaders(await headers());
  if (!ip) return { error: "no_ip" };
  const name = label.replace(/\s+/g, " ").trim().slice(0, 60);

  const r = await inClinic(access, async (c) => {
    if (await onClinicNetwork(c, access.clinicId, ip)) return { error: "exists" as const };
    const ins = await c.query(
      `insert into clinic_networks (clinic_id, ip, label, added_by, last_seen_at) values ($1, $2, $3, $4, now())
       on conflict (clinic_id, ip) do nothing returning id`,
      [access.clinicId, ip, name, access.session.user.id]
    );
    if (!ins.rowCount) return { error: "exists" as const };
    await audit(c, {
      clinicId: access.clinicId,
      userId: access.session.user.id,
      impersonatedBy: access.session.impersonatedBy,
      action: "attendance.network_add",
      entity: "clinic",
      entityId: access.clinicId,
      detail: { ip: networkKey(ip), label: name },
    });
    return { ip, id: ins.rows[0].id as string };
  });
  return r;
}

export async function removeNetworkAction(slug: string, id: string): Promise<{ error?: Err }> {
  const access = await requireClinic(slug);
  if (!can(access, "settings.staff") || !can(access, "hr")) return { error: "forbidden" };
  if (!z.string().uuid().safeParse(id).success) return { error: "not_found" };
  await inClinic(access, async (c) => {
    const del = await c.query(`delete from clinic_networks where id = $1 and clinic_id = $2 returning ip, label`, [id, access.clinicId]);
    if (!del.rowCount) return;
    await audit(c, {
      clinicId: access.clinicId,
      userId: access.session.user.id,
      impersonatedBy: access.session.impersonatedBy,
      action: "attendance.network_remove",
      entity: "clinic",
      entityId: access.clinicId,
      detail: { ip: networkKey(del.rows[0].ip), label: del.rows[0].label },
    });
  });
  return {};
}

/**
 * This browser, as the clinic's reception screen. It is given a cookie and
 * nothing else: the screen page (/attend) needs nobody signed in, so the
 * receptionist logging out does not take the code off the wall.
 */
export async function pairScreenAction(slug: string, name: string): Promise<{ error?: Err; id?: string }> {
  const access = await requireClinic(slug);
  if (!can(access, "settings.staff") || !can(access, "hr") || access.isImpersonating) return { error: "forbidden" };
  const label = name.replace(/\s+/g, " ").trim().slice(0, 60);
  const token = newScreenToken();
  const ip = ipFromHeaders(await headers());
  const id = await inClinic(access, async (c) => {
    const ins = await c.query(
      `insert into attendance_screens (clinic_id, name, secret, token_hash, paired_by, last_seen_at, last_ip)
       values ($1, $2, $3, $4, $5, now(), $6) returning id`,
      [access.clinicId, label, newScreenSecret(), hashScreenToken(token), access.session.user.id, ip]
    );
    await audit(c, {
      clinicId: access.clinicId,
      userId: access.session.user.id,
      impersonatedBy: access.session.impersonatedBy,
      action: "attendance.screen_pair",
      entity: "clinic",
      entityId: access.clinicId,
      detail: { screenId: ins.rows[0].id, name: label },
    });
    return ins.rows[0].id as string;
  });
  (await cookies()).set(SCREEN_COOKIE, `${id}.${token}`, { httpOnly: true, secure: true, sameSite: "lax", path: "/", maxAge: 60 * 60 * 24 * 730 });
  return { id };
}

export async function revokeScreenAction(slug: string, id: string): Promise<{ error?: Err }> {
  const access = await requireClinic(slug);
  if (!can(access, "settings.staff") || !can(access, "hr")) return { error: "forbidden" };
  if (!z.string().uuid().safeParse(id).success) return { error: "not_found" };
  await inClinic(access, async (c) => {
    const u = await c.query(
      `update attendance_screens set revoked_at = now() where id = $1 and clinic_id = $2 and revoked_at is null returning name`,
      [id, access.clinicId]
    );
    if (!u.rowCount) return;
    await audit(c, {
      clinicId: access.clinicId,
      userId: access.session.user.id,
      impersonatedBy: access.session.impersonatedBy,
      action: "attendance.screen_revoke",
      entity: "clinic",
      entityId: access.clinicId,
      detail: { screenId: id, name: u.rows[0].name },
    });
  });
  return {};
}

/** Who clocks in: by pay deal, always, or never — per person. */
export async function setClockModeAction(slug: string, memberId: string, mode: ClockMode): Promise<{ error?: Err }> {
  const access = await requireClinic(slug);
  if (!can(access, "settings.staff") || !can(access, "hr")) return { error: "forbidden" };
  if (!z.string().uuid().safeParse(memberId).success || !["auto", "always", "never"].includes(mode)) return { error: "invalid" };
  const r = await inClinic(access, async (c): Promise<{ error?: Err }> => {
    const u = await c.query(`update clinic_members set clock_mode = $3 where id = $1 and clinic_id = $2`, [memberId, access.clinicId, mode]);
    if (!u.rowCount) return { error: "not_found" };
    await audit(c, {
      clinicId: access.clinicId,
      userId: access.session.user.id,
      impersonatedBy: access.session.impersonatedBy,
      action: "attendance.mode",
      entity: "clinic_member",
      entityId: memberId,
      detail: { mode },
    });
    return {};
  });
  if (!r.error) revalidatePath(`/c/${slug}/hr`, "layout");
  return r;
}
