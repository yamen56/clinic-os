/**
 * QA for HR step 3a: clocking in at the reception (2026-12-05).
 *
 *   npx tsx scripts/qa-reception.ts
 *
 * The owner pairs the reception computer once; it then shows a code that
 * changes every 30 seconds — a QR to scan and four digits to type — and, when
 * the owner turns the kiosk on, the staff's names and a PIN pad. A phone that
 * types or scans the code was in front of that screen a moment ago. The photo
 * safeguard is off unless the owner turns it on; its pictures are shown only to
 * whoever runs the team, and deleted after 60 days.
 *
 * Needs the dev server (qa-warm) and the local database on 5544.
 */
import { existsSync } from "node:fs";
import path from "node:path";
import { chromium, type Browser, type Page } from "playwright";
import { Client } from "pg";
import bcrypt from "bcryptjs";
import type { Capability } from "../src/lib/permissions";

try {
  process.loadEnvFile?.();
} catch {}

const BASE = process.env.APP_URL || "http://localhost:3000";
const PG = `postgres://postgres:postgres@127.0.0.1:${process.env.PG_PORT || 5544}/clinicos`;
const TAG = Date.now().toString(36);
const SLUG = `qa-rcp-${TAG}`;
const PASSWORD = "password123";
const TZ = "Asia/Amman";
const email = (who: string) => `rcp-${who}-${TAG}@test.local`;
const CLINIC_IP = "203.0.113.88";
const HOME_IP = "198.51.100.23";
const STORAGE = path.resolve(process.cwd(), process.env.STORAGE_DIR || "./storage");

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
const noSideways = (page: Page) => page.evaluate("document.documentElement.scrollWidth <= window.innerWidth + 1") as Promise<boolean>;

type Where = { ip?: string; width?: number; locale?: string };

async function signIn(browser: Browser, who: string, where: Where = {}): Promise<Page> {
  const ctx = await browser.newContext({
    viewport: { width: where.width ?? 1440, height: 1000 },
    permissions: ["camera"],
    extraHTTPHeaders: where.ip ? { "x-forwarded-for": where.ip } : {},
  });
  await ctx.addCookies([{ name: "cos_locale", value: where.locale ?? "en", url: BASE }]);
  const page = await ctx.newPage();
  await page.goto(`${BASE}/login`, { timeout: 120000 });
  await page.waitForLoadState("networkidle");
  await page.fill('input[name="email"]', email(who));
  await page.fill('input[name="password"]', PASSWORD);
  await page.click('button[type="submit"]');
  // "commit": the dashboard behind the sign-in keeps the load event waiting.
  await page.waitForURL((u) => !u.pathname.includes("login"), { timeout: 120000, waitUntil: "commit" });
  return page;
}

async function open(page: Page, p: string) {
  await page.goto(p.startsWith("/attend") ? `${BASE}${p}` : `${BASE}/c/${SLUG}${p}`, { timeout: 120000 });
  await page.waitForLoadState("networkidle");
}

async function main() {
  /* ================================================ the code, without a browser */
  const C = await import("../src/lib/attendance/desk-code");
  const E = await import("../src/lib/attendance/evidence");

  console.log("\n[the code on the screen]");
  const secret = C.newScreenSecret();
  const t0 = Date.UTC(2026, 11, 5, 9, 0, 10);
  const w0 = C.windowAt(t0);
  check(/^\d{4}$/.test(C.deskDigits(secret, w0)) && C.deskToken(secret, w0).length === 16, "four digits to type, a 16-character token in the QR");
  check(C.digitsMatch(secret, C.deskDigits(secret, w0), t0) && C.tokenMatches(secret, C.deskToken(secret, w0), t0), "the code showing now is accepted");
  check(C.digitsMatch(secret, C.deskDigits(secret, w0), t0 + 30_000) && C.tokenMatches(secret, C.deskToken(secret, w0), t0 + 30_000), "…and still the next 30 seconds, for a phone that read it at the last second");
  check(!C.tokenMatches(secret, C.deskToken(secret, w0), t0 + 60_000), "a minute later the QR it carried is refused");
  check(!C.tokenMatches(C.newScreenSecret(), C.deskToken(secret, w0), t0), "another screen's code is refused");
  check(!C.digitsMatch(secret, "12a4", t0) && !C.digitsMatch(secret, "123", t0), "anything but four digits is refused");
  const distinct = new Set(Array.from({ length: 40 }, (_, i) => C.deskDigits(secret, w0 + i))).size;
  check(distinct >= 30, `the digits change from window to window (${distinct} different in 40)`);
  check(C.parseScreenCookie("not-a-cookie") === null && C.parseScreenCookie(`${"a".repeat(8)}-aaaa-aaaa-aaaa-${"a".repeat(12)}.${"x".repeat(43)}`) !== null, "the screen's cookie is read strictly");

  console.log("\n[how far a reception clock-in is believed]");
  const off = { required: false, taken: false };
  check(E.judgeDesk({ onNetwork: true, sharedDevice: false, photo: off }).confidence === "verified", "the screen's code on the clinic's internet: verified");
  check(E.judgeDesk({ onNetwork: false, sharedDevice: false, photo: off }).confidence === "likely", "the screen's code from another internet: likely");
  check(E.judgeDesk({ onNetwork: true, sharedDevice: true, photo: off }).confidence === "check", "one phone clocking in two people: needs a look");
  check(E.judgeDesk({ onNetwork: true, sharedDevice: false, photo: { required: true, taken: false } }).confidence === "check", "the photo asked for and not taken: needs a look");
  check(E.judgeKiosk({ photo: off }).confidence === "likely", "a PIN at the screen: likely — the place is sure, the person only as sure as a PIN");
  check(E.judgeKiosk({ photo: { required: true, taken: true } }).confidence === "verified", "…verified with a photo");

  /* ================================================ the screen, the phones, the kiosk */
  const db = new Client({ connectionString: PG });
  await db.connect();
  const hash = bcrypt.hashSync(PASSWORD, 10);
  const allDay = Object.fromEntries(["sun", "mon", "tue", "wed", "thu", "fri", "sat"].map((d) => [d, [["00:00", "23:59"]]]));
  const clinic = (
    await db.query(`insert into clinics (name, slug, features, working_hours, timezone) values ('QA Reception', $1, '{"hr": true}', $2, $3) returning id`, [
      SLUG,
      JSON.stringify(allDay),
      TZ,
    ])
  ).rows[0].id as string;
  await db.query(`insert into whatsapp_sessions (clinic_id) values ($1)`, [clinic]);
  const member = async (who: string, name: string, role: string, permissions: object, o: { owner?: boolean; pin?: string } = {}) => {
    const u = (
      await db.query(`insert into users (email, password_hash, full_name, locale, kiosk_pin_hash) values ($1, $2, $3, 'en', $4) returning id`, [
        email(who),
        hash,
        name,
        o.pin ? bcrypt.hashSync(o.pin, 10) : null,
      ])
    ).rows[0].id as string;
    const m = (
      await db.query(`insert into clinic_members (clinic_id, user_id, role, is_owner, permissions, working_hours) values ($1, $2, $3, $4, $5, $6) returning id`, [
        clinic,
        u,
        role,
        o.owner ?? false,
        JSON.stringify(permissions),
        JSON.stringify(allDay),
      ])
    ).rows[0].id as string;
    return { user: u, member: m };
  };
  const silentMap = (list: Capability[]) => ({ level: "custom", caps: Object.fromEntries(list.map((c) => [c, true])) });
  const owner = await member("owner", "QA Owner", "other", { level: "full" }, { owner: true });
  const desk = await member("desk", "QA Desk", "receptionist", silentMap(["dashboard", "calendar"]), { pin: "2468" });
  const nurse = await member("nurse", "QA Nurse", "other", silentMap(["dashboard"]));
  const manager = await member("manager", "QA Manager", "other", silentMap(["dashboard", "settings", "settings.staff"]));
  const guesser = await member("guesser", "QA Guesser", "other", silentMap(["dashboard"]));

  const punches = async (memberId: string) =>
    (
      await db.query(
        `select p.id, p.kind, p.way, p.confidence, p.reasons, p.evidence, p.ip, ph.storage_path
           from attendance_punches p left join attendance_photos ph on ph.punch_id = p.id
          where p.member_id = $1 order by p.created_at`,
        [memberId]
      )
    ).rows;
  const screenRow = async () => (await db.query(`select id, secret, last_ip, revoked_at from attendance_screens where clinic_id = $1 order by created_at desc limit 1`, [clinic])).rows[0];

  const { purgeAttendancePhotos } = await import("../worker/attendance");
  const { pool } = await import("../worker/db");
  const browser = await chromium.launch({ args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"] });
  const errors: string[] = [];
  try {
    console.log("\n[the owner sets up the reception]");
    const o = await signIn(browser, "owner", { ip: CLINIC_IP });
    o.on("pageerror", (e) => errors.push(e.message));
    await open(o, "/hr/settings");
    await o.locator("[data-att-on] [role=switch]").click();
    check((await o.locator("[data-att-way]").count()) === 3, "three ways to choose from: the phone, the screen's code, name and PIN");
    check((await o.locator("[data-att-way] input:checked").count()) === 0, "…none ticked for the owner");
    check((await o.locator("[data-att-photo]").count()) === 0 && (await o.locator("[data-att-screens-section]").count()) === 0, "no photo switch or screens until a way is ticked");
    await o.locator('[data-att-way="desk"] input').check();
    check(await o.locator("[data-att-need-screen]").isVisible(), "ticking the screen's code asks for a reception screen");
    check((await o.locator('[data-att-photo="off"]').count()) === 1, "the photo safeguard is there, and off");
    await o.locator('[data-att-way="kiosk"] input').check();
    await o.locator("[data-att-screen-name]").fill("Front desk");
    await o.locator("[data-att-pair]").click();
    await o.locator("[data-att-screens] [data-att-screen]").first().waitFor({ timeout: 20000 });
    const scr = await screenRow();
    check(!!scr && scr.last_ip === CLINIC_IP, "this browser is paired as a screen, on the clinic's address");
    check((await o.locator(`[data-att-screen="${scr.id}"]`).innerText()).includes("This browser"), "…and says it is this browser");
    check((await o.locator('[data-att-way="desk"] input:checked').count()) === 1, "pairing kept what was ticked and not yet saved");
    const cookies = await o.context().cookies();
    const screenCookie = cookies.find((c) => c.name === "cos_screen");
    check(screenCookie?.httpOnly && screenCookie.value.startsWith(`${scr.id}.`), "the screen carries its own cookie, out of the page's reach");
    check(
      (await db.query(`select token_hash from attendance_screens where id = $1`, [scr.id])).rows[0].token_hash !== screenCookie?.value.split(".")[1],
      "the database keeps only the cookie's hash"
    );
    await o.locator("[data-att-save]").click();
    await o.waitForTimeout(1500);
    const saved = (await db.query(`select attendance from clinics where id = $1`, [clinic])).rows[0].attendance;
    check(saved.on === true && saved.ways.join() === "desk,kiosk" && saved.photo === false, "saved: the screen's code and the kiosk, no photo");
    check(
      (await db.query(`select count(*)::int as n from audit_log where clinic_id = $1 and action = 'attendance.screen_pair'`, [clinic])).rows[0].n === 1,
      "pairing a screen is in the Activity log"
    );
    const phoneSettings = await signIn(browser, "owner", { ip: CLINIC_IP, width: 390 });
    await open(phoneSettings, "/hr/settings");
    check(await noSideways(phoneSettings), "the settings fit a phone");
    await phoneSettings.context().close();

    console.log("\n[the screen]");
    await open(o, "/attend");
    await o.locator("[data-attend-digits]").waitFor({ timeout: 30000 });
    const shown = (await o.locator("[data-attend-digits]").getAttribute("data-attend-digits")) ?? "";
    check(/^\d{4}$/.test(shown), `the screen shows four digits (${shown})`);
    check((await o.locator("[data-attend-code] svg").count()) === 1, "…and a QR");
    check(await o.locator("[data-attend-kiosk]").isVisible(), "…and a way in by name");
    const fresh = await screenRow();
    check(C.digitsMatch(fresh.secret, shown), "the digits on the screen are the screen's own code");
    const anon = await browser.newContext();
    const anonCode = await anon.request.get(`${BASE}/attend/code`);
    check(anonCode.status() === 401, "a browser that was never paired gets no code");
    const anonPage = await anon.newPage();
    await anonPage.goto(`${BASE}/attend`, { timeout: 120000 });
    await anonPage.waitForLoadState("networkidle");
    check((await anonPage.locator('[data-attend-state="unpaired"]').count()) === 1, "…and is told to set itself up from HR");
    await anon.close();
    const arCtx = await browser.newContext({ viewport: { width: 1024, height: 768 } });
    await arCtx.addCookies([{ name: "cos_locale", value: "ar", url: BASE }, { ...screenCookie!, sameSite: "Lax" }]);
    const ar = await arCtx.newPage();
    await ar.goto(`${BASE}/attend`, { timeout: 120000 });
    await ar.locator("[data-attend-digits]").waitFor({ timeout: 30000 });
    check((await seen(ar)).includes("تسجيل الدخول أو الخروج"), "in Arabic on an Arabic browser");
    check(await noSideways(ar), "the screen fits a tablet");
    await arCtx.close();

    console.log("\n[typing the code on the phone]");
    const d = await signIn(browser, "desk", { ip: CLINIC_IP, width: 390 });
    d.on("pageerror", (e) => errors.push(e.message));
    await open(d, "/hr");
    check(await d.locator("[data-clock-code]").isVisible(), "the desk's phone asks for the screen's code");
    check(await d.locator("[data-clock-button]").isDisabled(), "…and cannot clock in without it, the phone way being off");
    check(await noSideways(d), "no sideways scroll on a phone");
    const s1 = await screenRow();
    const w = C.windowAt(Date.now());
    const good = new Set([C.deskDigits(s1.secret, w), C.deskDigits(s1.secret, w - 1), C.deskDigits(s1.secret, w + 1)]);
    let wrong = "0000";
    for (let i = 0; good.has(wrong); i++) wrong = String(i).padStart(4, "0");
    await d.locator("[data-clock-code]").fill(wrong);
    await d.locator("[data-clock-button]").click();
    await d.locator("[data-clock-notice]").waitFor({ timeout: 20000 });
    await d.locator("[data-clock-notice-ok]").click();
    await d.waitForFunction("document.body.innerText.includes('That code has changed')", undefined, { timeout: 20000 });
    check((await punches(desk.member)).length === 0, "a wrong code is refused, and nothing is saved");
    const readFromScreen = async () => {
      await o.reload();
      await o.locator("[data-attend-digits]").waitFor({ timeout: 30000 });
      return (await o.locator("[data-attend-digits]").getAttribute("data-attend-digits")) ?? "";
    };
    await d.locator("[data-clock-code]").fill(await readFromScreen());
    await d.locator("[data-clock-button]").click();
    await d.locator('[data-clock-state="in"]').waitFor({ timeout: 30000 });
    let ps = await punches(desk.member);
    check(ps.length === 1 && ps[0].way === "desk" && ps[0].confidence === "verified", "the code from the screen, on the clinic's internet: clocked in, verified");
    check(ps[0].evidence.screen === s1.id && ps[0].evidence.code === "typed" && ps[0].reasons.includes("screen_network"), "the punch names the screen, that it was typed, and the shared internet");

    const n = await signIn(browser, "nurse", { ip: HOME_IP, width: 390 });
    n.on("pageerror", (e) => errors.push(e.message));
    await open(n, "/hr");
    await n.locator("[data-clock-code]").fill(await readFromScreen());
    await n.locator("[data-clock-button]").click();
    await n.locator("[data-clock-notice-ok]").click();
    await n.locator('[data-clock-state="in"]').waitFor({ timeout: 30000 });
    ps = await punches(nurse.member);
    check(ps[0]?.way === "desk" && ps[0].confidence === "likely" && ps[0].reasons.includes("desk_code"), "the code from another internet: likely");

    const g = await signIn(browser, "guesser", { ip: HOME_IP, width: 390 });
    await open(g, "/hr");
    await g.locator("[data-clock-code]").fill(wrong);
    await g.locator("[data-clock-button]").click();
    await g.locator("[data-clock-notice-ok]").click();
    await g.waitForFunction("document.body.innerText.includes('That code has changed')", undefined, { timeout: 20000 });
    for (let i = 0; i < 5; i++) {
      await g.locator("[data-clock-code]").fill(wrong);
      await g.locator("[data-clock-button]").click();
      await g.waitForTimeout(700);
    }
    await g.locator("[data-clock-code]").fill(await readFromScreen());
    await g.locator("[data-clock-button]").click();
    await g.waitForFunction("document.body.innerText.includes('Too many tries')", undefined, { timeout: 20000 });
    check((await punches(guesser.member)).length === 0, "after six tries even the right code waits: four digits cannot be guessed");
    await g.context().close();

    console.log("\n[scanning the QR]");
    const m = await signIn(browser, "manager", { ip: CLINIC_IP, width: 390 });
    m.on("pageerror", (e) => errors.push(e.message));
    await open(m, `/hr/clock?s=${s1.id}&k=${"A".repeat(16)}`);
    check(await m.locator("[data-clock-scan]").isVisible(), "the QR opens a page with one button");
    check(await noSideways(m), "…that fits a phone");
    await m.locator("[data-clock-button]").click();
    await m.locator("[data-clock-notice-ok]").click();
    await m.waitForFunction("document.body.innerText.includes('That code has changed')", undefined, { timeout: 20000 });
    check((await punches(manager.member)).length === 0, "a made-up QR is refused");
    await open(m, `/hr/clock?s=${s1.id}&k=${C.deskToken(s1.secret, C.windowAt(Date.now()))}`);
    await m.locator("[data-clock-button]").click();
    await m.locator('[data-clock-state="in"]').waitFor({ timeout: 30000 });
    ps = await punches(manager.member);
    check(ps[0]?.way === "desk" && ps[0].evidence.code === "scan" && ps[0].confidence === "verified", "the screen's QR, scanned on the clinic's internet: verified");
    await open(m, "/hr/clock?s=nonsense&k=x");
    await m.waitForURL((u) => u.pathname === `/c/${SLUG}/hr`, { timeout: 30000 }).catch(() => {});
    check(new URL(m.url()).pathname === `/c/${SLUG}/hr`, "a broken link goes to HR");

    console.log("\n[name and PIN at the screen]");
    await o.reload();
    await o.locator("[data-attend-kiosk]").click();
    await o.locator(`[data-attend-person="${nurse.member}"]`).click();
    await o.locator("[data-attend-result]").waitFor({ timeout: 10000 });
    check((await o.locator("[data-attend-result]").innerText()).includes("QA Nurse has no PIN yet"), "somebody with no PIN is told where to set one");
    await o.locator(`[data-attend-person="${desk.member}"]`).click();
    for (const k of "1111") await o.locator(`[data-pin-key="${k}"]`).click();
    await o.locator("[data-pin-ok]").click();
    await o.waitForFunction("document.body.innerText.includes('Wrong PIN')", undefined, { timeout: 20000 });
    check((await punches(desk.member)).length === 1, "a wrong PIN saves nothing");
    for (const k of "2468") await o.locator(`[data-pin-key="${k}"]`).click();
    await o.locator("[data-pin-ok]").click();
    await o.locator('[data-attend-result="out"]').waitFor({ timeout: 20000 });
    check((await o.locator("[data-attend-result]").innerText()).includes("Goodbye, QA Desk"), "the right PIN clocks the desk out — in or out follows their last punch");
    ps = await punches(desk.member);
    check(ps[1]?.way === "kiosk" && ps[1].kind === "out" && ps[1].confidence === "likely" && ps[1].evidence.screen === s1.id, "a kiosk punch: likely, at that screen");
    await o.waitForTimeout(500);
    check((await o.locator("[data-attend-digits]").count()) === 1, "and the screen is back to its code");

    console.log("\n[the photo safeguard]");
    await open(o, "/hr/settings");
    await o.locator("[data-att-photo] [role=switch]").click();
    await o.locator("[data-att-save]").click();
    await o.waitForTimeout(1500);
    check((await db.query(`select attendance->>'photo' as p from clinics where id = $1`, [clinic])).rows[0].p === "true", "the owner turns the photo on");
    await open(o, "/attend");
    await o.locator("[data-attend-kiosk]").click();
    await o.locator(`[data-attend-person="${desk.member}"]`).click();
    for (const k of "2468") await o.locator(`[data-pin-key="${k}"]`).click();
    await o.locator("[data-pin-ok]").click();
    await o.locator("[data-selfie-take]").waitFor({ timeout: 20000 });
    await o.waitForTimeout(1200);
    await o.locator("[data-selfie-take]").click();
    await o.locator("[data-selfie-use]").click();
    await o.locator('[data-attend-result="in"]').waitFor({ timeout: 20000 });
    ps = await punches(desk.member);
    const kioskPhoto = ps[2];
    check(kioskPhoto?.way === "kiosk" && kioskPhoto.confidence === "verified" && kioskPhoto.reasons.includes("photo"), "the kiosk with a photo: verified");
    check(!!kioskPhoto?.storage_path && existsSync(path.join(STORAGE, kioskPhoto.storage_path)), "the photo is stored");

    await open(n, "/hr");
    await n.locator("[data-clock-code]").fill(await readFromScreen());
    await n.locator("[data-clock-button]").click();
    await n.locator("[data-selfie-take]").waitFor({ timeout: 20000 });
    check((await punches(nurse.member)).length === 1, "on the phone the photo comes first; nothing is sent before it");
    await n.waitForTimeout(1200);
    await n.locator("[data-selfie-take]").click();
    await n.locator("[data-selfie-use]").click();
    await n.locator('[data-clock-state="out"]').waitFor({ timeout: 30000 });
    ps = await punches(nurse.member);
    check(ps[1]?.kind === "out" && !!ps[1].storage_path && ps[1].reasons.includes("photo"), "the nurse clocks out with a photo");

    console.log("\n[who sees the photos]");
    const asOwner = await o.request.get(`${BASE}/api/c/${SLUG}/attendance/photo/${kioskPhoto.id}`);
    check(asOwner.status() === 200 && (asOwner.headers()["content-type"] ?? "").includes("image/jpeg"), "the owner can open a clock-in's photo");
    const asNurse = await n.request.get(`${BASE}/api/c/${SLUG}/attendance/photo/${kioskPhoto.id}`);
    check(asNurse.status() === 403 || asNurse.status() === 404, `the nurse cannot (${asNurse.status()})`);
    await open(o, "/hr/attendance");
    check((await o.locator(`[data-att-row="${desk.member}"] [data-punch-photo]`).count()) === 1, "the board shows a photo link on the clock-in that has one");
    await open(n, `/hr/attendance/${nurse.member}`);
    check((await n.locator("[data-punch-photo]").count()) === 0, "…and the nurse's own timesheet does not");

    console.log("\n[after 60 days]");
    await db.query(`update attendance_photos set created_at = now() - interval '61 days' where clinic_id = $1`, [clinic]);
    const gone = await purgeAttendancePhotos({ force: true });
    check(gone >= 2, `the worker deletes photos past 60 days (${gone})`);
    check(!existsSync(path.join(STORAGE, kioskPhoto.storage_path)), "…the file itself");
    check((await db.query(`select count(*)::int as n from attendance_photos where clinic_id = $1 and purged_at is null`, [clinic])).rows[0].n === 0, "…and marks the row, keeping that one was taken");
    check((await o.request.get(`${BASE}/api/c/${SLUG}/attendance/photo/${kioskPhoto.id}`)).status() === 404, "the link answers 404 after");
    check((await punches(desk.member)).length === 3, "the punches themselves are untouched");

    console.log("\n[switching things off]");
    await db.query(`update clinics set attendance = attendance || '{"ways": ["kiosk"]}'::jsonb where id = $1`, [clinic]);
    await open(d, "/hr");
    check((await d.locator("[data-clock]").count()) === 0, "with only the kiosk on, the phone offers no clock-in");
    await open(m, `/hr/clock?s=${s1.id}&k=${C.deskToken(s1.secret, C.windowAt(Date.now()))}`);
    await m.waitForURL((u) => u.pathname === `/c/${SLUG}/hr`, { timeout: 30000 }).catch(() => {});
    check(new URL(m.url()).pathname === `/c/${SLUG}/hr`, "…and a scanned QR goes to HR");
    await open(o, "/attend");
    check((await o.locator("[data-attend-digits]").count()) === 0 && (await o.locator("[data-attend-kiosk]").count()) === 1, "the screen shows the names but no code");
    await db.query(`update clinics set features = '{"hr": false}'::jsonb where id = $1`, [clinic]);
    await open(o, "/attend");
    check((await o.locator('[data-attend-state="off"]').count()) === 1, "the HR module off: the screen says attendance is off");
    await db.query(`update clinics set features = '{"hr": true}'::jsonb, attendance = attendance || '{"ways": ["desk", "kiosk"]}'::jsonb where id = $1`, [clinic]);

    await open(o, "/hr/settings");
    await o.locator(`[data-att-revoke-screen="${s1.id}"]`).click();
    await o.locator(`[data-att-revoke-screen="${s1.id}"]`).waitFor({ state: "detached", timeout: 10000 });
    await o.waitForTimeout(1000);
    check(!!(await screenRow()).revoked_at, "the owner stops using the screen");
    await open(o, "/attend");
    check((await o.locator('[data-attend-state="unpaired"]').count()) === 1, "…and it shows no code any more");
    check((await o.request.get(`${BASE}/attend/code`)).status() === 401, "…nor gives one");

    for (const p of [o, d, n, m]) await p.context().close();
    if (errors.length) check(false, `page errors: ${errors.join(" | ")}`);
  } finally {
    await browser.close();
    await db.query(`delete from clinics where id = $1`, [clinic]);
    await db.query(`delete from users where email like $1`, [`rcp-%-${TAG}@test.local`]);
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
