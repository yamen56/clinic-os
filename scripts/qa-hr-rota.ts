/**
 * QA for HR step 1: the module and the rota (2026-12-05).
 *
 *   npx tsx scripts/qa-hr-rota.ts
 *
 * HR is a module like the others: off for every clinic until the agency
 * switches it on, and gone again — screens, nav, the slot engine's reading of
 * the rota — when it is switched off. Inside it, everybody sees their own
 * week and whoever holds `hr.team` runs everybody's: a different day, a day
 * off, on-call, a usual week, last week's changes copied. For a doctor the
 * rota is the bookable hours, so the slot engine is checked against it.
 *
 * Needs the dev server (qa-warm) and the local database on 5544.
 */
import { chromium, type Browser, type Page } from "playwright";
import { Client } from "pg";
import type { PoolClient } from "pg";
import bcrypt from "bcryptjs";
import { DateTime } from "luxon";
import type { Capability } from "../src/lib/permissions";

try {
  process.loadEnvFile?.();
} catch {}

const BASE = process.env.APP_URL || "http://localhost:3000";
const PG = `postgres://postgres:postgres@127.0.0.1:${process.env.PG_PORT || 5544}/clinicos`;
const TAG = Date.now().toString(36);
const SLUG = `qa-hr-${TAG}`;
const PASSWORD = "password123";
const TZ = "Asia/Amman";
const email = (who: string) => `hr-${who}-${TAG}@test.local`;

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

/** Laid-out text only — the whole dictionary ships in every page. */
const seen = (page: Page): Promise<string> => page.evaluate("document.body.innerText") as Promise<string>;

async function signIn(browser: Browser, who: string, opts: { width?: number; locale?: string } = {}): Promise<Page> {
  const ctx = await browser.newContext({ viewport: { width: opts.width ?? 1440, height: 1000 } });
  await ctx.addCookies([{ name: "cos_locale", value: opts.locale ?? "en", url: BASE }]);
  const page = await ctx.newPage();
  await page.goto(`${BASE}/login`, { timeout: 120000 });
  await page.waitForLoadState("networkidle");
  await page.fill('input[name="email"]', email(who));
  await page.fill('input[name="password"]', PASSWORD);
  await page.click('button[type="submit"]');
  await page.waitForURL((u) => !u.pathname.includes("login"), { timeout: 120000 });
  return page;
}

async function openHr(page: Page, week?: string) {
  await page.goto(`${BASE}/c/${SLUG}/hr${week ? `?w=${week}` : ""}`, { timeout: 120000 });
  await page.waitForLoadState("networkidle");
}

async function main() {
  /* ================================================ the rules, without a browser */
  const P = await import("../src/lib/permissions");
  const F = await import("../src/lib/features");
  const W = await import("../worker/features");
  const R = await import("../src/lib/rota");

  console.log("\n[the module]");
  check(F.resolveFeatures({}).hr === false, "HR is off for a clinic whose row says nothing");
  check(F.resolveFeatures({ hr: true }).hr === true, "…and on only when switched on");
  check(W.OPT_IN.has("hr"), "the worker reads it the same way (opt-in)");
  const all = P.allCapabilities();
  const off = F.maskByFeatures(all, F.resolveFeatures({}));
  check(!off.hr && !off["hr.team"], "without the module nobody holds hr or hr.team, full access included");
  check(F.maskByFeatures(all, F.resolveFeatures({ hr: true })).hr === true, "with it, full access holds hr");

  console.log("\n[who holds what]");
  for (const preset of Object.keys(P.ACCESS_PRESETS) as (keyof typeof P.ACCESS_PRESETS)[]) {
    check(P.ACCESS_PRESETS[preset].includes("hr"), `the ${preset} starting point includes their own rota`);
  }
  check(
    (Object.keys(P.ACCESS_PRESETS) as (keyof typeof P.ACCESS_PRESETS)[]).filter((k) => P.ACCESS_PRESETS[k].includes("hr.team")).join() === "manager",
    "only the manager starts with running the team's rota"
  );
  const legacy = P.resolveCapabilities(P.toAccessSetting("custom", P.capabilitiesFor(["dashboard", "calendar"])) as never, {
    isOwner: false,
    role: "receptionist",
  });
  // A map saved before hr existed has no key for it at all.
  const silent = (list: Capability[]) => ({ level: "custom", caps: Object.fromEntries(list.map((c) => [c, true])) });
  const old = P.resolveCapabilities(silent(["dashboard", "calendar"]), { isOwner: false, role: "receptionist" });
  check(old.hr === true && old["hr.team"] === false, "an old map that never mentioned HR gets their own rota, not the team's");
  const oldManager = P.resolveCapabilities(silent(["dashboard", "settings", "settings.staff"]), { isOwner: false, role: "other" });
  check(oldManager["hr.team"] === true, "…and whoever manages the staff runs the rota");
  check(legacy.hr === false, "an explicit no (a map saved with every key) is honoured");
  const ticked = P.withSection(P.capabilitiesFor(["dashboard"]), "hr", true);
  check(ticked.hr && !ticked["hr.team"], "ticking HR never ticks running the team's rota with it");

  console.log("\n[the day's rules]");
  check(JSON.stringify(R.cleanRanges([["17:00", "21:00"], ["09:00", "14:00"]])) === '[["09:00","14:00"],["17:00","21:00"]]', "ranges are sorted");
  check(R.cleanRanges([["09:00", "14:00"], ["13:00", "18:00"]]) === null, "overlapping ranges are refused");
  check(R.cleanRanges([["14:00", "09:00"]]) === null, "a range that ends before it starts is refused");
  check(JSON.stringify(R.cleanRanges([["20:00", "24:00"]])) === '[["20:00","23:59"]]', "“till midnight” is kept as the day's last minute");
  check(R.rangesText([["20:00", "23:59"]]) === "20:00–24:00", "…and read back as 24:00");
  const clinicHours = { sun: [["09:00", "21:00"]], mon: [["09:00", "21:00"]], tue: [["09:00", "21:00"]], wed: [["09:00", "21:00"]], thu: [["09:00", "21:00"]], fri: [], sat: [] } as Record<string, [string, string][]>;
  const doc = { id: "d", userId: "u", name: "D", role: "doctor" as const, title: null, usual: null };
  const desk = { id: "r", userId: "u2", name: "R", role: "receptionist" as const, title: null, usual: null };
  const ctx = (o: Partial<Parameters<typeof R.cellFor>[3]> = {}) => ({ clinicHours, blocked: new Set<string>(), rows: new Map(), away: new Map(), ...o });
  const sun = "2026-12-06";
  check(R.cellFor(doc, sun, TZ, ctx()).state === "work" && R.cellFor(doc, sun, TZ, ctx()).ranges[0][0] === "09:00", "a doctor with no week of their own works the clinic's hours");
  check(R.cellFor(desk, sun, TZ, ctx()).state === "none", "anybody else with no week has no set hours");
  check(R.cellFor(doc, "2026-12-11", TZ, ctx()).state === "off", "a weekday the clinic is shut is off");
  check(R.cellFor(doc, sun, TZ, ctx({ blocked: new Set([sun]) })).state === "closed", "a blocked date is closed");
  const rows = new Map([["d", new Map([[sun, [{ member_id: "d", on_date: sun, kind: "work" as const, ranges: [["10:00", "12:00"]] as [string, string][], note: "" }]]])]]);
  check(R.cellFor(doc, sun, TZ, ctx({ rows, blocked: new Set([sun]) })).state === "work", "a rota day wins over a blocked date");
  check(R.cellFor(doc, sun, TZ, ctx({ rows, away: new Map([["d", [[sun, sun]]]]) })).state === "away", "a day off (0124) wins over everything");
  const cov = R.coverageFor(
    [doc, { ...desk, usual: { sun: [["09:00", "14:00"]] } }],
    new Map([
      ["d", [R.cellFor(doc, sun, TZ, ctx())]],
      ["r", [R.cellFor({ ...desk, usual: { sun: [["09:00", "14:00"]] } }, sun, TZ, ctx())]],
    ]),
    [sun],
    [
      { date: sun, minute: 10 * 60 },
      { date: sun, minute: 16 * 60 },
    ]
  );
  check(cov[0].bookings === 2 && cov[0].uncovered === 1, "a 16:00 booking with the desk gone at 14:00 is uncovered; the 10:00 one is not");
  check(R.coverageFor([doc], new Map([["d", [R.cellFor(doc, sun, TZ, ctx())]]]), [sun], [{ date: sun, minute: 16 * 60 }])[0].uncovered === 0, "a doctor working alone is never short of a desk");

  /* ================================================ the screen and the server */
  const db = new Client({ connectionString: PG });
  await db.connect();
  const hash = bcrypt.hashSync(PASSWORD, 10);
  const everyDay = JSON.stringify(Object.fromEntries(["sun", "mon", "tue", "wed", "thu", "fri", "sat"].map((d) => [d, [["09:00", "21:00"]]])));
  const clinic = (
    await db.query(`insert into clinics (name, slug, features, working_hours, timezone) values ('QA HR', $1, '{"hr": true}', $2, $3) returning id`, [
      SLUG,
      everyDay,
      TZ,
    ])
  ).rows[0].id as string;
  await db.query(`insert into whatsapp_sessions (clinic_id) values ($1)`, [clinic]);
  const member = async (who: string, name: string, role: string, permissions: object, owner = false, hours: object | null = null) => {
    const u = (
      await db.query(`insert into users (email, password_hash, full_name, locale) values ($1, $2, $3, 'en') returning id`, [email(who), hash, name])
    ).rows[0].id as string;
    const m = (
      await db.query(
        `insert into clinic_members (clinic_id, user_id, role, is_owner, permissions, working_hours) values ($1, $2, $3, $4, $5, $6) returning id`,
        [clinic, u, role, owner, JSON.stringify(permissions), hours ? JSON.stringify(hours) : null]
      )
    ).rows[0].id as string;
    return { user: u, member: m };
  };
  const silentMap = (list: Capability[]) => ({ level: "custom", caps: Object.fromEntries(list.map((c) => [c, true])) });
  const owner = await member("owner", "QA Owner", "other", { level: "full" }, true);
  const doctor = await member("doctor", "QA Doctor", "doctor", silentMap(["dashboard", "calendar", "patients"]));
  const deskHours = Object.fromEntries(["sun", "mon", "tue", "wed", "thu", "fri", "sat"].map((d) => [d, [["09:00", "14:00"]]]));
  const deskM = await member("desk", "QA Desk", "receptionist", silentMap(["dashboard", "calendar"]), false, deskHours);
  const manager = await member("manager", "QA Manager", "other", silentMap(["dashboard", "settings", "settings.staff"]));

  const now = DateTime.now().setZone(TZ);
  const today = now.toISODate()!;
  const weekStart = R.weekStartOf(now);
  const next = weekStart.plus({ days: 7 });
  const dOff = next.toISODate()!;
  const dWork = next.plus({ days: 1 }).toISODate()!;
  const service = (await db.query(`insert into services (clinic_id, name, duration_min) values ($1, 'QA Visit', 30) returning id`, [clinic])).rows[0].id as string;
  const patient = (await db.query(`insert into patients (clinic_id, full_name) values ($1, 'QA Patient') returning id`, [clinic])).rows[0].id as string;
  const at = (date: string, hm: string) => DateTime.fromISO(`${date}T${hm}`, { zone: TZ });
  for (const hm of ["10:00", "16:00"]) {
    const s = at(dWork, hm);
    await db.query(
      `insert into appointments (clinic_id, patient_id, doctor_member_id, service_id, starts_at, ends_at) values ($1, $2, $3, $4, $5, $6)`,
      [clinic, patient, doctor.member, service, s.toUTC().toISO(), s.plus({ minutes: 30 }).toUTC().toISO()]
    );
  }

  const { computeSlots } = await import("../src/lib/slots");
  const slotsOn = async (date: string) =>
    computeSlots(db as unknown as PoolClient, {
      clinicId: clinic,
      tz: TZ,
      clinicHours: JSON.parse(everyDay),
      blockedDates: [],
      serviceId: service,
      doctorMemberId: doctor.member,
      minNoticeMin: 0,
      granularityMin: 30,
      linkDoctorIds: [],
      dateISO: date,
    });
  const local = (iso: string) => DateTime.fromISO(iso).setZone(TZ).toFormat("HH:mm");

  const browser = await chromium.launch();
  const errors: string[] = [];
  try {
    console.log("\n[the owner runs the rota]");
    const o = await signIn(browser, "owner");
    o.on("pageerror", (e) => errors.push(e.message));
    await openHr(o);
    check(await o.locator("[data-hr-grid]").isVisible(), "the owner sees everybody's week");
    const text = await seen(o);
    for (const n of ["QA Doctor", "QA Desk", "QA Manager"]) check(text.includes(n), `…with ${n} on it`);
    check(await o.locator(`nav a[href="/c/${SLUG}/hr"]`).first().count(), "HR is in the menu");
    const deskToday = o.locator(`[data-hr-cell="${deskM.member}:${today}"]`);
    check((await deskToday.innerText()).includes("09:00–14:00"), "the desk's usual week shows on today");

    // Next week's bookings against the desk, before anybody else is given hours.
    await openHr(o, dOff);
    check(await o.locator(`[data-hr-coverage="${dWork}"] [data-hr-uncovered="1"]`).count(), "the 16:00 visit with the desk gone at 14:00 is shown as uncovered");
    await openHr(o);

    // The manager's usual week, from the rota.
    await o.click(`[data-hr-person="${manager.member}"]`);
    await o.locator("[data-hr-week-sheet]").waitFor();
    await o.locator("[data-hr-week-sheet] button[role=switch], [data-hr-week-sheet] input[type=checkbox]").first().click();
    await o.click("[data-hr-week-save]");
    await o.waitForFunction(() => !document.querySelector("[data-hr-week-sheet]"), null, { timeout: 30000 });
    const mgrHours = (await db.query(`select working_hours from clinic_members where id = $1`, [manager.member])).rows[0].working_hours;
    check(mgrHours && Array.isArray(mgrHours.sun) && mgrHours.sun.length > 0, "a usual week set from the rota is saved on the member");

    console.log("\n[next week: a day off, different hours, coverage]");
    await o.click("[data-hr-next]");
    await o.waitForURL((u) => u.searchParams.get("w") === dOff, { timeout: 60000 });
    await o.waitForLoadState("networkidle");
    check(!(await o.locator(`[data-hr-coverage="${dWork}"] [data-hr-uncovered]`).count()), "…and covered once the manager works till 21:00");

    await o.click(`[data-hr-cell="${doctor.member}:${dOff}"]`);
    await o.locator("[data-hr-day-sheet]").waitFor();
    await o.click('[data-hr-mode="off"]');
    await o.fill("[data-hr-note]", "Conference");
    await o.click("[data-hr-save]");
    await o.waitForFunction(() => !document.querySelector("[data-hr-day-sheet]"), null, { timeout: 30000 });
    const offRow = (await db.query(`select kind, note from rota_days where member_id = $1 and on_date = $2`, [doctor.member, dOff])).rows;
    check(offRow.length === 1 && offRow[0].kind === "off" && offRow[0].note === "Conference", "a day off is one row, with its note");

    await o.click(`[data-hr-cell="${doctor.member}:${dWork}"]`);
    await o.locator("[data-hr-day-sheet]").waitFor();
    await o.click('[data-hr-mode="work"]');
    await o.fill('[data-hr-day-sheet] [data-hr-from="0"]', "10:00");
    await o.fill('[data-hr-day-sheet] [data-hr-to="0"]', "12:00");
    await o.click("[data-hr-save]");
    await o.waitForFunction(() => !document.querySelector("[data-hr-day-sheet]"), null, { timeout: 30000 });
    const workRow = (await db.query(`select kind, ranges from rota_days where member_id = $1 and on_date = $2`, [doctor.member, dWork])).rows;
    check(workRow.length === 1 && JSON.stringify(workRow[0].ranges) === '[["10:00","12:00"]]', "different hours are saved as that day's ranges");
    const auditRow = (
      await db.query(`select detail from audit_log where clinic_id = $1 and action = 'rota.day' and detail->>'date' = $2 order by created_at desc limit 1`, [clinic, dWork])
    ).rows[0];
    check(auditRow?.detail?.clashes === 1, "the 16:00 visit now outside the doctor's hours is counted, and stays booked");
    const stillBooked = (await db.query(`select count(*)::int as n from appointments where doctor_member_id = $1 and status = 'scheduled'`, [doctor.member])).rows[0].n;
    check(stillBooked === 2, "nothing was moved or cancelled");

    await openHr(o, dOff);
    check((await o.locator(`[data-hr-cell="${doctor.member}:${dOff}"]`).getAttribute("data-state")) === "off", "the day off shows on the rota");
    check((await o.locator(`[data-hr-cell="${doctor.member}:${dWork}"]`).innerText()).includes("10:00–12:00"), "…and the different hours");

    const told = (await db.query(`select title, body, url from notifications where user_id = $1 and kind = 'rota_changed' order by created_at`, [doctor.user])).rows;
    check(told.length === 2, "the doctor was told about each change");
    check(told.some((n) => n.body === "10:00–12:00") && told.some((n) => n.body === "Off"), "…in words: the hours, or off");
    check(told.every((n) => String(n.url).includes(`/c/${SLUG}/hr?w=${dOff}`)), "…with a link to that week");

    console.log("\n[the rota is the bookable hours]");
    check((await slotsOn(dOff)).length === 0, "a doctor off on the rota offers no times that day");
    const workSlots = (await slotsOn(dWork)).map((s) => local(s.startISO));
    check(JSON.stringify(workSlots) === '["10:30","11:00","11:30"]', `different hours offer only those hours, minus the booked 10:00 (${workSlots.join(" ")})`);
    check((await slotsOn(next.plus({ days: 2 }).toISODate()!)).length === 24, "a day the rota says nothing about keeps the usual week");

    console.log("\n[copying last week]");
    await openHr(o, next.plus({ days: 7 }).toISODate()!);
    await o.click("[data-hr-copy]");
    await o.waitForFunction(() => document.body.innerText.includes("Changes copied"), null, { timeout: 30000 });
    const copied = (
      await db.query(`select on_date::text as d, kind from rota_days where member_id = $1 and on_date > $2::date order by on_date`, [doctor.member, dWork])
    ).rows;
    check(
      copied.length === 2 && copied[0].d === next.plus({ days: 7 }).toISODate() && copied[0].kind === "off",
      "last week's day off and different hours are copied a week later"
    );
    await o.click("[data-hr-copy]");
    await o.waitForFunction(() => document.body.innerText.includes("no changes to copy") || document.body.innerText.includes("Changes copied: 0"), null, { timeout: 30000 }).catch(() => {});
    check(
      (await db.query(`select count(*)::int as n from rota_days where member_id = $1 and on_date > $2::date`, [doctor.member, dWork])).rows[0].n === 2,
      "copying twice adds nothing: days already decided are left alone"
    );

    console.log("\n[on call now, and the past]");
    await openHr(o);
    await o.click(`[data-hr-cell="${doctor.member}:${today}"]`);
    await o.locator("[data-hr-day-sheet]").waitFor();
    await o.locator("[data-hr-day-sheet] button[role=switch], [data-hr-day-sheet] input[type=checkbox]").first().click();
    await o.getByRole("button", { name: "All day" }).click();
    await o.click("[data-hr-save]");
    await o.waitForFunction(() => !document.querySelector("[data-hr-day-sheet]"), null, { timeout: 30000 });
    await openHr(o);
    check((await o.locator("[data-hr-oncall-now]").innerText().catch(() => "")).includes("QA Doctor"), "the doctor on call today shows as on call now");
    const onCallRow = (await db.query(`select kind, ranges from rota_days where member_id = $1 and on_date = $2`, [doctor.member, today])).rows;
    check(onCallRow.length === 1 && onCallRow[0].kind === "on_call", "on call alone leaves the day's hours to the usual week");
    await openHr(o, weekStart.minus({ days: 7 }).toISODate()!);
    check((await o.locator("[data-hr-grid] button[data-hr-cell]:enabled").count()) === 0, "a week gone by cannot be changed");

    console.log("\n[a phone]");
    const phone = await signIn(browser, "owner", { width: 390 });
    await openHr(phone);
    check(await phone.locator(`[data-hr-day-tab="${today}"]`).isVisible(), "a phone shows one day at a time");
    const sideways = await phone.evaluate("document.scrollingElement.scrollWidth - document.scrollingElement.clientWidth");
    check(Number(sideways) <= 1, `the page does not scroll sideways (${sideways}px)`);
    await phone.context().close();

    console.log("\n[everybody else]");
    const d = await signIn(browser, "desk");
    await openHr(d);
    check(await d.locator("[data-hr-mine]").isVisible(), "the desk sees their own week");
    check((await d.locator("[data-hr-grid]").count()) === 0 && (await d.locator("[data-hr-copy]").count()) === 0, "…and nobody else's, and cannot copy");
    check((await d.locator(`[data-hr-my-day="${today}"]`).innerText()).includes("09:00–14:00"), "…with their hours on it");
    await d.context().close();
    const m = await signIn(browser, "manager");
    await openHr(m);
    check(await m.locator("[data-hr-grid]").isVisible(), "whoever manages the staff runs the rota");
    await m.context().close();
    await db.query(`update users set locale = 'ar' where id = $1`, [manager.user]);
    const ar = await signIn(browser, "manager", { locale: "ar" });
    await openHr(ar);
    check((await seen(ar)).includes("شؤون الموظفين"), "the page reads in Arabic");
    await ar.context().close();

    console.log("\n[the module switched off]");
    await db.query(`update clinics set features = '{"hr": false}' where id = $1`, [clinic]);
    await o.goto(`${BASE}/c/${SLUG}/hr`, { timeout: 120000 });
    await o.waitForURL((u) => !u.pathname.endsWith("/hr"), { timeout: 60000 }).catch(() => {});
    check(!new URL(o.url()).pathname.endsWith("/hr"), "the HR page sends the owner home");
    await o.waitForLoadState("networkidle");
    check((await o.locator(`nav a[href="/c/${SLUG}/hr"]`).count()) === 0, "HR is gone from the menu");
    check((await slotsOn(dOff)).length === 24, "the booking link goes back to the usual week");
    check((await db.query(`select count(*)::int as n from rota_days where clinic_id = $1`, [clinic])).rows[0].n === 5, "…and the rota is kept for when it comes back");
    await db.query(`update clinics set features = '{"hr": true}' where id = $1`, [clinic]);
    check((await slotsOn(dOff)).length === 0, "switched on again, the rota decides again");

    await o.context().close();
    if (errors.length) check(false, `page errors: ${errors.join(" | ")}`);
  } finally {
    await browser.close();
    await db.query(`delete from clinics where id = $1`, [clinic]);
    await db.query(`delete from users where email like $1`, [`hr-%-${TAG}@test.local`]);
    await db.end();
  }
  void owner;
  console.log(`\n${passed} passed, ${failed} failed.`);
  if (failed) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
