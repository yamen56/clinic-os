/**
 * QA for HR step 2: attendance (2026-12-05).
 *
 *   npx tsx scripts/qa-attendance.ts
 *
 * Attendance is off until the owner turns it on, and no way of clocking in is
 * chosen for them. Once on, a person clocks in on their phone; the server
 * decides how far to believe it from where the phone was and which network it
 * came from, and the owner only has to look at what needs a look. Punches are
 * never edited: a day is put right by a correction — asked for, or recorded
 * with a reason — and a month can be locked for payroll. The worker reminds,
 * and closes a day nobody closed.
 *
 * Needs the dev server (qa-warm) and the local database on 5544.
 */
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { Client } from "pg";
import bcrypt from "bcryptjs";
import { DateTime } from "luxon";
import type { Capability } from "../src/lib/permissions";

try {
  process.loadEnvFile?.();
} catch {}

const BASE = process.env.APP_URL || "http://localhost:3000";
const PG = `postgres://postgres:postgres@127.0.0.1:${process.env.PG_PORT || 5544}/clinicos`;
const TAG = Date.now().toString(36);
const SLUG = `qa-att-${TAG}`;
const PASSWORD = "password123";
const TZ = "Asia/Amman";
const email = (who: string) => `att-${who}-${TAG}@test.local`;
const HERE = { latitude: 31.9539, longitude: 35.9106 };
const FAR = { latitude: 31.995, longitude: 35.955 };
const CLINIC_IP = "203.0.113.77";
const HOME_IP = "198.51.100.9";

let failed = 0;
let passed = 0;
const check = (cond: unknown, m: string) => {
  if (cond) {
    passed++;
    console.log(`✓ ${m}`);
  } else {
    failed++;
    console.log(`✗ ${m}`);
  }
};

const seen = (page: Page): Promise<string> => page.evaluate("document.body.innerText") as Promise<string>;

type Where = { geo?: { latitude: number; longitude: number } | null; ip?: string; width?: number; locale?: string };

async function signIn(browser: Browser, who: string, where: Where = {}): Promise<Page> {
  const ctx = await browser.newContext({
    viewport: { width: where.width ?? 1440, height: 1000 },
    ...(where.geo ? { geolocation: { ...where.geo, accuracy: 20 }, permissions: ["geolocation"] } : {}),
    extraHTTPHeaders: where.ip ? { "x-forwarded-for": where.ip } : {},
  });
  await ctx.addCookies([{ name: "cos_locale", value: where.locale ?? "en", url: BASE }]);
  const page = await ctx.newPage();
  await page.goto(`${BASE}/login`, { timeout: 120000 });
  await page.waitForLoadState("networkidle");
  await page.fill('input[name="email"]', email(who));
  await page.fill('input[name="password"]', PASSWORD);
  await page.click('button[type="submit"]');
  await page.waitForURL((u) => !u.pathname.includes("login"), { timeout: 120000 });
  return page;
}

async function open(page: Page, path: string) {
  await page.goto(`${BASE}/c/${SLUG}${path}`, { timeout: 120000 });
  await page.waitForLoadState("networkidle");
}

const noSideways = (page: Page) => page.evaluate("document.documentElement.scrollWidth <= window.innerWidth + 1") as Promise<boolean>;

async function main() {
  /* ================================================ the rules, without a browser */
  const E = await import("../src/lib/attendance/evidence");
  const S = await import("../src/lib/attendance/settings");
  const D = await import("../src/lib/attendance/day");
  const LD = await import("../src/lib/attendance/load");

  console.log("\n[nothing is chosen for the owner]");
  const def = S.parseAttendance({});
  check(def.on === false && def.ways.length === 0, "attendance starts off, with no way of clocking in chosen");
  check(!S.clockingOpen({ ...def, on: true }), "on without a way chosen, nobody can clock in yet");
  check(S.parseAttendance({ on: true, ways: ["phone", "telepathy"] }).ways.join() === "phone", "an unknown way is dropped");

  console.log("\n[who clocks in]");
  check(!S.mustClock({ clock_mode: "auto", commission_percent: 40, on_call_fee: null }), "a percentage doctor is counted from their visits");
  check(!S.mustClock({ clock_mode: "auto", commission_percent: null, on_call_fee: 15 }), "…and so is a per-visit doctor");
  check(S.mustClock({ clock_mode: "auto", commission_percent: null, on_call_fee: null }), "staff on a salary, or with no deal, clock in");
  check(S.mustClock({ clock_mode: "always", commission_percent: 40, on_call_fee: null }), "the owner can ask anybody to clock in");
  check(!S.mustClock({ clock_mode: "never", commission_percent: null, on_call_fee: null }), "…or excuse anybody");

  console.log("\n[how far a clock-in is believed]");
  const clinicAt = { lat: HERE.latitude, lng: HERE.longitude, radiusM: 150 };
  const inside = { lat: HERE.latitude + 0.0004, lng: HERE.longitude, accuracy: 15 };
  const far = { lat: FAR.latitude, lng: FAR.longitude, accuracy: 15 };
  const j = (fix: typeof inside | null, onNetwork: boolean, sharedDevice = false, clinic = clinicAt) => E.judgePhone({ fix, clinic, onNetwork, sharedDevice });
  check(E.distanceM(inside, clinicAt) > 30 && E.distanceM(inside, clinicAt) < 60, `distance is measured in metres (${E.distanceM(inside, clinicAt)} m)`);
  check(j(inside, true).confidence === "verified", "inside the fence on the clinic's network: verified");
  check(j(inside, false).confidence === "likely", "inside the fence alone: likely — a phone's location can be faked");
  check(j(null, true).confidence === "likely", "the clinic's network with no location: likely");
  check(j(far, false).confidence === "check" && j(far, false).reasons.includes("outside_fence"), "away from the clinic: needs a look, not refused");
  check(j(far, true).confidence === "check" && j(far, true).reasons.includes("network_but_far"), "the clinic's network but the phone far away: needs a look");
  check(j(null, false).confidence === "check" && j(null, false).reasons.includes("no_location"), "nothing to go on: needs a look");
  check(j({ ...inside, accuracy: 900 }, false).reasons.includes("rough_location") && j({ ...inside, accuracy: 900 }, false).confidence === "check", "a fix too rough to place them counts as no location");
  check(j(inside, true, true).confidence === "check" && j(inside, true, true).reasons.includes("shared_device"), "one phone clocking in two people: needs a look, whatever else is true");
  check(j(inside, true, false, { lat: null, lng: null, radiusM: 150 } as never).confidence === "likely", "with no clinic location set, the network alone is likely");
  check(LD.networkKey("2a01:9700:1234:5678:aaaa::1") === LD.networkKey("2a01:9700:1234:5678:bbbb:cccc:dddd:2"), "IPv6 addresses on one router match by their /64");
  check(LD.networkKey("::ffff:203.0.113.77") === "203.0.113.77" && LD.networkKey("203.0.113.78") !== "203.0.113.77", "IPv4 must match exactly");

  console.log("\n[a day's arithmetic]");
  const day = "2026-11-10"; // a Tuesday, in the past
  const work = (ranges: [string, string][]) => ({ date: day, state: "work" as const, ranges, changed: false, onCall: null, note: "" });
  const iso = (hm: string, d = day) => DateTime.fromISO(`${d}T${hm}`, { zone: TZ }).toUTC().toISO()!;
  let n = 0;
  const punch = (kind: "in" | "out", hm: string, extra: Partial<import("../src/lib/attendance/day").RawPunch> = {}) => ({
    id: `p${++n}`,
    member_id: "m",
    kind,
    at: iso(hm),
    way: "phone" as const,
    confidence: "verified" as const,
    reasons: [],
    ...extra,
  });
  const later = DateTime.fromISO("2026-11-20T12:00", { zone: TZ });
  const sum = (ranges: [string, string][], punches: ReturnType<typeof punch>[], fixes: import("../src/lib/attendance/day").RawFix[] = [], activity: import("../src/lib/attendance/day").Activity | null = null) =>
    D.summariseDay({ date: day, tz: TZ, cell: work(ranges), punches: D.applyFixes(punches, fixes), graceMin: 10, now: later, activity });
  const a = sum([["09:00", "14:00"]], [punch("in", "09:20"), punch("out", "14:00")]);
  check(a.lateMin === 20 && a.workedMin === 280 && a.status === "done", "in at 09:20 for 09:00: 20 minutes late, 4:40 worked");
  check(sum([["09:00", "14:00"]], [punch("in", "09:08"), punch("out", "14:00")]).lateMin === 0, "within the grace minutes is not late");
  check(sum([["09:00", "14:00"]], [punch("in", "09:00"), punch("out", "13:30")]).earlyMin === 30, "out at 13:30: left 30 minutes early");
  check(sum([["09:00", "14:00"]], [punch("in", "09:00"), punch("out", "16:00")]).overMin === 120, "out at 16:00: two hours over");
  check(sum([["09:00", "14:00"]], []).status === "absent", "nothing on a working day: absent");
  const split = sum([["09:00", "13:00"], ["17:00", "21:00"]], [punch("in", "09:00"), punch("out", "13:00")]);
  check(split.status === "done" && split.absentMin === 240 && split.flags.includes("absent"), "a split shift with the evening missed: the evening counts as absent");
  check(sum([["09:00", "14:00"]], [punch("in", "09:00")]).status === "no_out", "a past day left clocked in: no clock-out");
  check(sum([["09:00", "14:00"]], [punch("in", "09:00", { confidence: "check" }), punch("out", "14:00")]).flags.includes("check"), "a doubtful punch is flagged");
  const accepted = sum([["09:00", "14:00"]], [punch("in", "09:00", { id: "pa", confidence: "check" }), punch("out", "14:00")], [
    { id: "f1", member_id: "m", kind: "accept", punch_kind: null, at: null, punch_id: "pa", reason: "", status: "approved" },
  ]);
  check(!accepted.flags.includes("check"), "…until it is accepted");
  const voided = sum([["09:00", "14:00"]], [punch("in", "08:00", { id: "pv" }), punch("in", "09:00"), punch("out", "14:00")], [
    { id: "f2", member_id: "m", kind: "void", punch_kind: null, at: null, punch_id: "pv", reason: "", status: "approved" },
  ]);
  check(voided.workedMin === 300 && voided.punches.some((p) => p.voided), "a punch set aside is shown but not counted");
  const added = sum([["09:00", "14:00"]], [punch("out", "14:00")], [
    { id: "f3", member_id: "m", kind: "add", punch_kind: "in", at: iso("09:00"), punch_id: null, reason: "forgot", status: "approved" },
  ]);
  check(added.workedMin === 300 && !added.flags.includes("no_in"), "an approved correction adds the missing clock-in");
  const pendingAdd = sum([["09:00", "14:00"]], [punch("out", "14:00")], [
    { id: "f4", member_id: "m", kind: "add", punch_kind: "in", at: iso("09:00"), punch_id: null, reason: "forgot", status: "pending" },
  ]);
  check(pendingAdd.flags.includes("no_in"), "…and a pending one does not, yet");
  const busy = { first: iso("09:05"), last: iso("13:50"), count: 14 };
  check(sum([["09:00", "14:00"]], [], [], busy).flags.includes("worked_without_clock"), "absent on the clock but busy in the app: flagged");
  check(sum([["09:00", "14:00"]], [punch("in", "09:00"), punch("out", "11:00")], [], busy).flags.includes("active_after_out"), "busy in the app long after clocking out: flagged");
  const offDay = D.summariseDay({ date: day, tz: TZ, cell: { ...work([]), state: "off" }, punches: D.applyFixes([punch("in", "10:00"), punch("out", "12:00")], []), graceMin: 10, now: later });
  check(offDay.overMin === 120, "work on a day off is all overtime");
  const t = D.monthTotals([a, split, sum([["09:00", "14:00"]], [])]);
  check(t.daysWorked === 2 && t.absentDays === 1 && t.lateDays === 1, "the month adds up: days worked, late, absent");

  /* ================================================ the screen, the server, the worker */
  const db = new Client({ connectionString: PG });
  await db.connect();
  const hash = bcrypt.hashSync(PASSWORD, 10);
  const everyDay = JSON.stringify(Object.fromEntries(["sun", "mon", "tue", "wed", "thu", "fri", "sat"].map((d) => [d, [["00:00", "23:59"]]])));
  const clinic = (
    await db.query(`insert into clinics (name, slug, features, working_hours, timezone) values ('QA Attendance', $1, '{"hr": true}', $2, $3) returning id`, [
      SLUG,
      everyDay,
      TZ,
    ])
  ).rows[0].id as string;
  await db.query(`insert into whatsapp_sessions (clinic_id) values ($1)`, [clinic]);
  const member = async (who: string, name: string, role: string, permissions: object, o: { owner?: boolean; hours?: object | null; percent?: number } = {}) => {
    const u = (
      await db.query(`insert into users (email, password_hash, full_name, locale) values ($1, $2, $3, 'en') returning id`, [email(who), hash, name])
    ).rows[0].id as string;
    const m = (
      await db.query(
        `insert into clinic_members (clinic_id, user_id, role, is_owner, permissions, working_hours, commission_percent) values ($1, $2, $3, $4, $5, $6, $7) returning id`,
        [clinic, u, role, o.owner ?? false, JSON.stringify(permissions), o.hours ? JSON.stringify(o.hours) : null, o.percent ?? null]
      )
    ).rows[0].id as string;
    return { user: u, member: m };
  };
  const silentMap = (list: Capability[]) => ({ level: "custom", caps: Object.fromEntries(list.map((c) => [c, true])) });
  const allDay = Object.fromEntries(["sun", "mon", "tue", "wed", "thu", "fri", "sat"].map((d) => [d, [["00:00", "23:59"]]]));
  const owner = await member("owner", "QA Owner", "other", { level: "full" }, { owner: true });
  const desk = await member("desk", "QA Desk", "receptionist", silentMap(["dashboard", "calendar"]), { hours: allDay });
  const nurse = await member("nurse", "QA Nurse", "other", silentMap(["dashboard"]), { hours: allDay });
  const manager = await member("manager", "QA Manager", "other", silentMap(["dashboard", "settings", "settings.staff"]), { hours: allDay });
  const doctor = await member("doctor", "QA Doctor", "doctor", silentMap(["dashboard", "calendar", "patients"]), { percent: 40 });
  const late = await member("late", "QA Late", "receptionist", silentMap(["dashboard"]));

  const now = DateTime.now().setZone(TZ);
  const today = now.toISODate()!;
  const lastMonth = now.minus({ months: 1 }).toFormat("yyyy-MM");
  const notes = async (userId: string, kind: string) =>
    (await db.query(`select count(*)::int as n from notifications where user_id = $1 and kind = $2`, [userId, kind])).rows[0].n as number;
  const punches = async (memberId: string) =>
    (await db.query(`select kind, way, confidence, reasons, evidence, ip from attendance_punches where member_id = $1 order by created_at`, [memberId])).rows;

  const { attendanceWatch, attendanceDayCounts } = await import("../worker/attendance");
  const { pool } = await import("../worker/db");
  const browser = await chromium.launch();
  const errors: string[] = [];
  try {
    console.log("\n[off until the owner turns it on]");
    const o = await signIn(browser, "owner", { geo: HERE, ip: CLINIC_IP });
    o.on("pageerror", (e) => errors.push(e.message));
    await open(o, "/hr");
    check((await o.locator('[data-hr-tab="settings"]').count()) === 1, "the owner has HR's settings tab");
    check((await o.locator('[data-hr-tab="attendance"]').count()) === 0, "…and no attendance tab while attendance is off");
    check((await o.locator("[data-clock]").count()) === 0, "nobody is offered a clock-in while it is off");

    await open(o, "/hr/settings");
    await o.locator("[data-att-on] [role=switch]").click();
    check(await o.locator("[data-att-need-way]").isVisible(), "switched on, no way of clocking in is ticked for the owner");
    await o.locator('[data-att-way="phone"] input').check();
    check(await o.locator("[data-att-need-place]").isVisible(), "the phone needs the clinic's place or its internet");
    await o.locator("[data-att-locate]").click();
    await o.locator('[data-att-place="set"]').waitFor({ timeout: 20000 });
    check(true, "“Use where I am now” takes the phone's position");
    await o.locator("[data-att-network-name]").fill("Reception Wi-Fi");
    await o.locator("[data-att-add-network]").click();
    await o.locator(`[data-att-network="${CLINIC_IP}"]`).waitFor({ timeout: 20000 });
    check(true, "the internet the owner is on is added as the clinic's");
    await o.locator("[data-att-save]").click();
    await o.waitForTimeout(1500);
    const saved = (await db.query(`select attendance from clinics where id = $1`, [clinic])).rows[0].attendance;
    check(saved.on === true && saved.ways.join() === "phone" && Math.abs(saved.lat - HERE.latitude) < 0.001 && saved.radiusM === 150, "saved: on, by phone, the clinic's place, 150 m");
    check((await db.query(`select count(*)::int as n from audit_log where clinic_id = $1 and action = 'attendance.settings'`, [clinic])).rows[0].n === 1, "the change is in the Activity log");
    await open(o, "/hr/settings");
    check(
      (await o.locator(`[data-att-person="${doctor.member}"]`).innerText()).includes("counted from visits") &&
        (await o.locator(`[data-att-person="${desk.member}"]`).innerText()).includes("clocks in"),
      "who clocks in follows the pay deal: the percentage doctor is counted from visits, the desk clocks in"
    );

    console.log("\n[clocking in on the phone]");
    const d = await signIn(browser, "desk", { geo: HERE, ip: CLINIC_IP, width: 390 });
    d.on("pageerror", (e) => errors.push(e.message));
    await open(d, "/hr");
    check(await d.locator("[data-clock]").isVisible(), "the desk is offered Clock in");
    check(await noSideways(d), "no sideways scroll on a phone");
    await d.locator("[data-clock-button]").click();
    await d.locator("[data-clock-notice]").waitFor({ timeout: 20000 });
    check((await punches(desk.member)).length === 0, "before the first clock-in they are told what is recorded, and nothing is saved yet");
    await d.locator("[data-clock-notice-ok]").click();
    await d.locator('[data-clock-state="in"]').waitFor({ timeout: 30000 });
    let ps = await punches(desk.member);
    check(ps.length === 1 && ps[0].kind === "in" && ps[0].confidence === "verified", "at the clinic on its internet: clocked in, verified");
    check(ps[0].evidence.device && ps[0].evidence.distanceM < 150 && ps[0].ip === CLINIC_IP, "the punch keeps the phone, the distance and the address");
    check((await db.query(`select attendance_notice_at from clinic_members where id = $1`, [desk.member])).rows[0].attendance_notice_at, "…and that they read the notice");
    await d.waitForTimeout(800);
    await d.locator("[data-clock-button]").click();
    await d.locator('[data-clock-state="out"]').waitFor({ timeout: 30000 });
    ps = await punches(desk.member);
    check(ps.length === 2 && ps[1].kind === "out", "clocked out");

    let threw = "";
    try {
      await db.query(`update attendance_punches set at = at - interval '1 hour' where member_id = $1`, [desk.member]);
    } catch (e) {
      threw = (e as Error).message;
    }
    check(threw.includes("append-only"), "a punch cannot be edited, even by the database owner");
    threw = "";
    try {
      await db.query(`delete from attendance_punches where member_id = $1`, [desk.member]);
    } catch (e) {
      threw = (e as Error).message;
    }
    check(threw.includes("append-only"), "…or deleted");

    console.log("\n[from away, and from somebody else's phone]");
    const away = await signIn(browser, "nurse", { geo: FAR, ip: HOME_IP, width: 390 });
    await open(away, "/hr");
    await away.locator("[data-clock-button]").click();
    await away.locator("[data-clock-notice-ok]").click();
    await away.locator('[data-clock-state="in"]').waitFor({ timeout: 30000 });
    ps = await punches(nurse.member);
    check(ps[0]?.confidence === "check" && ps[0].reasons.includes("outside_fence"), "five kilometres away: saved, and marked to be looked at");
    check((await notes(owner.user, "attendance_team")) === 1 && (await notes(manager.user, "attendance_team")) === 1, "the owner and the manager are told");
    check((await notes(nurse.user, "attendance_team")) === 0, "…and not the nurse herself");
    // The desk's phone, used for the manager.
    const deskCookies = (await d.context().cookies()).filter((c) => c.name === "cos_clockdev");
    const shared = await signIn(browser, "manager", { geo: HERE, ip: CLINIC_IP, width: 390 });
    await shared.context().addCookies(deskCookies);
    await open(shared, "/hr");
    await shared.locator("[data-clock-button]").click();
    await shared.locator("[data-clock-notice-ok]").click();
    await shared.locator('[data-clock-state="in"]').waitFor({ timeout: 30000 });
    ps = await punches(manager.member);
    check(ps[0]?.confidence === "check" && ps[0].reasons.includes("shared_device"), "the desk's phone clocking in the manager: needs a look, though it is at the clinic");
    await shared.context().close();

    console.log("\n[what needs a look]");
    await open(o, "/hr/attendance");
    check((await o.locator('[data-att-look-item="punch"]').count()) === 2, "the owner sees both doubtful clock-ins first");
    const nurseItem = o.locator(`[data-att-look-item="punch"][data-member="${nurse.member}"]`);
    check((await nurseItem.innerText()).includes("Away from the clinic"), "…with why");
    await nurseItem.locator("[data-att-yes]").click();
    await nurseItem.waitFor({ state: "detached", timeout: 20000 });
    check(
      (await db.query(`select status from attendance_fixes where member_id = $1 and kind = 'accept'`, [nurse.member])).rows[0]?.status === "approved",
      "accepting it is recorded as an approved fix; the punch itself is untouched"
    );
    check(await o.locator(`[data-att-row="${desk.member}"]`).isVisible(), "the desk is on today's board");
    check((await o.locator(`[data-att-row="${doctor.member}"]`).count()) === 0, "the percentage doctor is not — counted from visits");
    check((await o.locator(`[data-att-row="${desk.member}"] [data-punch]`).count()) === 2, "…with the desk's clock-in and clock-out");

    console.log("\n[asking for a correction]");
    await open(d, `/hr/attendance/${desk.member}`);
    check(await d.locator("[data-ts-ask]").isVisible(), "the desk can ask for a correction on their own timesheet");
    await d.locator("[data-ts-ask]").click();
    await d.locator('[data-fix-kind="in"]').click();
    await d.locator("[data-fix-time]").fill(DateTime.now().setZone(TZ).minus({ hours: 1 }).toFormat("HH:mm"));
    await d.locator("[data-fix-reason]").fill("Came early for the delivery");
    await d.locator("[data-fix-send]").click();
    await d.waitForTimeout(1500);
    const asked = (await db.query(`select id, status from attendance_fixes where member_id = $1 and kind = 'add'`, [desk.member])).rows;
    check(asked.length === 1 && asked[0].status === "pending", "the request waits for a decision");
    check((await notes(owner.user, "attendance_team")) === 3, "the owner is told somebody asked");
    check(await noSideways(d), "the timesheet fits a phone");
    await d.goto(`${BASE}/c/${SLUG}/hr/attendance/${nurse.member}`, { timeout: 120000 });
    // Guards redirect after the shell flushes: wait for the client to follow.
    await d.waitForURL((u) => !u.pathname.includes(nurse.member), { timeout: 30000 }).catch(() => {});
    check(!d.url().includes(nurse.member) && !(await seen(d)).includes("QA Nurse"), "the desk cannot open somebody else's timesheet");
    await open(d, "/hr/attendance");
    await d.waitForURL((u) => u.pathname.endsWith(`/hr/attendance/${desk.member}`), { timeout: 30000 }).catch(() => {});
    check(new URL(d.url()).pathname.endsWith(`/hr/attendance/${desk.member}`), "the attendance tab takes the desk to their own month");

    const m = await signIn(browser, "manager", { geo: HERE, ip: CLINIC_IP });
    m.on("pageerror", (e) => errors.push(e.message));
    await open(m, "/hr/attendance");
    const deskAsk = m.locator(`[data-att-look-item="fix"][data-member="${desk.member}"]`);
    check(await deskAsk.isVisible(), "the manager runs the team's attendance (they manage the staff)");
    check((await m.locator(`[data-att-look-item="punch"][data-member="${manager.member}"] [data-att-yes]`).count()) === 0, "…but cannot accept their own doubtful clock-in");
    await deskAsk.locator("[data-att-yes]").click();
    await deskAsk.waitFor({ state: "detached", timeout: 20000 });
    check((await db.query(`select status, decided_by from attendance_fixes where id = $1`, [asked[0].id])).rows[0].status === "approved", "the manager approves the desk's correction");
    check((await notes(desk.user, "attendance_fix_decided")) === 1, "the desk is told");
    await open(d, `/hr/attendance/${desk.member}`);
    const todayRow = d.locator(`[data-ts-day="${today}"]`);
    check((await todayRow.locator("[data-punch]").count()) === 3, "the day now counts the corrected clock-in with the real ones");

    console.log("\n[marking somebody in, with a reason]");
    await open(m, `/hr/attendance/${late.member}`);
    await m.locator("[data-ts-mark]").click();
    await m.locator('[data-fix-kind="in"]').click();
    await m.locator("[data-fix-time]").fill("00:05");
    await m.locator("[data-fix-reason]").fill("Phone was broken");
    await m.locator("[data-fix-send]").click();
    await m.waitForTimeout(1500);
    const marked = (await db.query(`select status, reason from attendance_fixes where member_id = $1 and kind = 'add'`, [late.member])).rows[0];
    check(marked?.status === "approved" && marked.reason === "Phone was broken", "recorded at once, as an approved fix with the reason");
    check((await db.query(`select count(*)::int as n from audit_log where clinic_id = $1 and action = 'attendance.mark'`, [clinic])).rows[0].n >= 1, "…and in the Activity log");

    console.log("\n[a month locked for payroll]");
    await open(o, `/hr/attendance/${desk.member}?m=${lastMonth}`);
    await o.locator('[data-ts-lock="lock"]').click();
    await o.getByRole("button", { name: "Lock the month" }).last().click();
    await o.locator("[data-ts-locked]").waitFor({ timeout: 20000 });
    check((await db.query(`select count(*)::int as n from attendance_months where clinic_id = $1`, [clinic])).rows[0].n === 1, "last month is locked");
    await open(d, `/hr/attendance/${desk.member}?m=${lastMonth}`);
    check((await d.locator("[data-ts-ask]").count()) === 0, "nothing can be asked for in a locked month");
    await open(o, `/hr/attendance/${desk.member}`);
    check((await o.locator("[data-ts-lock]").count()) === 0, "the month still being worked cannot be locked");

    console.log("\n[the worker]");
    const at = (hm: string) => DateTime.fromISO(`${today}T${hm}`, { zone: TZ });
    await db.query(`insert into rota_days (clinic_id, member_id, on_date, kind, ranges) values ($1, $2, $3, 'work', '[["09:00","14:00"]]')`, [clinic, late.member, today]);
    await db.query(`delete from attendance_fixes where member_id = $1`, [late.member]);
    await attendanceWatch({ force: true, now: at("09:20") });
    check((await notes(late.user, "attendance_nudge")) === 1, "not in twenty minutes after 09:00: reminded");
    await attendanceWatch({ force: true, now: at("09:25") });
    check((await notes(late.user, "attendance_nudge")) === 1, "…once");
    check((await notes(doctor.user, "attendance_nudge")) === 0, "the percentage doctor is never reminded");
    await db.query(
      `insert into attendance_punches (clinic_id, member_id, kind, at, way, confidence) values ($1, $2, 'in', $3, 'phone', 'verified')`,
      [clinic, late.member, at("09:02").toJSDate()]
    );
    await attendanceWatch({ force: true, now: at("14:35") });
    check((await notes(late.user, "attendance_nudge")) === 2, "still in half an hour after 14:00: reminded");
    await attendanceWatch({ force: true, now: at("18:05") });
    let lp = await punches(late.member);
    const auto = lp.find((p) => p.way === "auto");
    check(auto && auto.kind === "out" && auto.confidence === "check" && auto.reasons.includes("auto_out"), "four hours on: clocked out by the clinic, to be looked at");
    const autoAt = (await db.query(`select at from attendance_punches where member_id = $1 and way = 'auto'`, [late.member])).rows[0].at;
    check(DateTime.fromJSDate(autoAt).setZone(TZ).toFormat("HH:mm") === "14:00", "…at the end of their hours, not at the moment it noticed");
    await attendanceWatch({ force: true, now: at("18:10") });
    lp = await punches(late.member);
    check(lp.filter((p) => p.way === "auto").length === 1, "…once");
    check((await notes(late.user, "attendance_nudge")) === 3, "…and they are told it happened");
    const counts = await attendanceDayCounts(db as never, clinic, TZ);
    check(counts !== null && counts.look >= 1, `the end-of-day summary has an attendance line (${JSON.stringify(counts)})`);

    console.log("\n[Arabic]");
    await db.query(`update users set locale = 'ar' where id = $1`, [owner.user]);
    const ar = await signIn(browser, "owner", { locale: "ar", geo: HERE, ip: CLINIC_IP });
    await open(ar, "/hr/attendance");
    check((await seen(ar)).includes("يحتاج مراجعة"), "the attendance page reads in Arabic");
    await ar.context().close();

    console.log("\n[a person who clocked in stays on the record]");
    const { memberHistorySql } = await import("../src/lib/member-history");
    check((await db.query(`select ${memberHistorySql("m")} as h from clinic_members m where m.id = $1`, [nurse.member])).rows[0].h === true, "somebody with clock-ins cannot be deleted outright");

    console.log("\n[switched off]");
    await db.query(`update clinics set attendance = attendance || '{"on": false}' where id = $1`, [clinic]);
    await attendanceWatch({ force: true, now: at("09:20").plus({ days: 1 }) });
    check((await notes(late.user, "attendance_nudge")) === 3, "attendance off: no reminders");
    await open(d, "/hr");
    check((await d.locator("[data-clock]").count()) === 0, "…no clock-in");
    await open(d, "/hr/attendance");
    check(new URL(d.url()).pathname.endsWith("/hr"), "…and the attendance pages send people back to the rota");
    await db.query(`update clinics set attendance = attendance || '{"on": true}', features = '{"hr": false}' where id = $1`, [clinic]);
    await open(o, "/hr/attendance");
    await o.waitForURL((u) => !u.pathname.includes("/hr"), { timeout: 60000 }).catch(() => {});
    check(!new URL(o.url()).pathname.includes("/hr"), "the HR module off: attendance is gone with it");
    check((await db.query(`select count(*)::int as n from attendance_punches where clinic_id = $1`, [clinic])).rows[0].n >= 6, "…and every punch is kept for when it comes back");

    await o.context().close();
    await d.context().close();
    await away.context().close();
    await m.context().close();
    if (errors.length) check(false, `page errors: ${errors.join(" | ")}`);
  } finally {
    await browser.close();
    await db.query(`delete from clinics where id = $1`, [clinic]);
    await db.query(`delete from users where email like $1`, [`att-%-${TAG}@test.local`]);
    await db.end();
    await pool.end();
  }
  console.log(`\n${passed} passed, ${failed} failed.`);
  if (failed) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
