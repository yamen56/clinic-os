/**
 * Reports (2026-12-03): the section, its figures, and who may see what.
 *
 *   Figures, from the loaders on a clinic built here with known numbers:
 *     - no-show rate, cancellations by who, sources (walk-in apart)
 *     - a visit at 00:30 Amman time is that day's and that hour's
 *     - the waiting room's middle wait and time in the room
 *     - diary fill skips a doctor's day off and a closed day
 *     - planned with nothing booked leaves out a plan booked through
 *       appointment_items and a patient with a visit coming
 *     - done and not billed follows Ready to bill (a bridge is one)
 *     - the middle reply time leaves automations out
 *     - migration 0130 starts a doctor's stale Money tick at no
 *
 *   Access, in the browser:
 *     - owner: every tab, the Overview with its attention list, no Back link on a tab
 *     - a doctor on defaults: My work only; an area URL and an export are refused;
 *       My work never names a colleague
 *     - a partner doctor ticked Money: My work and Money, the payments download
 *     - the desk with a legacy Analytics tick: Money, and Finance has no Analytics tab
 *     - somebody with no report: no menu item, and /reports does not loop
 *     - the old /analytics?p= and /branches addresses lead to the reports
 *     - nothing on a report page spills sideways on a phone
 *
 *   npx tsx scripts/qa-reports.ts
 */
try { process.loadEnvFile?.(); } catch {}

import fs from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { Client } from "pg";
import { DateTime } from "luxon";
import { chromium, type BrowserContext, type Page } from "playwright";
import bcrypt from "bcryptjs";

const BASE = process.env.APP_URL || "http://localhost:3000";
const PG = `postgres://postgres:postgres@127.0.0.1:${process.env.PG_PORT || 5544}/clinicos`;
const SHOTS = process.env.QA_SHOTS_DIR || "";
const TZ = "Asia/Amman";

let passed = 0;
const failures: string[] = [];
function check(name: string, ok: boolean, detail = "") {
  if (ok) {
    passed++;
    console.log(`  ✓ ${name}${detail ? ` (${detail})` : ""}`);
  } else {
    failures.push(`${name}${detail ? ` — ${detail}` : ""}`);
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

async function main() {
  const { ar } = await import("../src/lib/i18n/ar");
  const { appointmentsReport } = await import("../src/lib/reports/appointments");
  const { treatmentsReport } = await import("../src/lib/reports/treatments");
  const { messagesReport } = await import("../src/lib/reports/messages");
  const { diaryFill } = await import("../src/lib/reports/diary");
  const { periodOf } = await import("../src/lib/reports/period");
  const { resolveCapabilities, withSection, capabilitiesFor } = await import("../src/lib/permissions");
  const { reportTabs } = await import("../src/lib/reports/tabs");

  const db = new Client({ connectionString: PG });
  await db.connect();
  // A run that crashed before its cleanup leaves its clinic behind; the next run clears it.
  await db.query(`delete from clinics where slug like 'qarep%'`);
  await db.query(`delete from users where email like '%-qarep%@test.local'`);
  const stamp = Date.now().toString(36);
  const slug = `qarep${stamp}`;
  const now = DateTime.now().setZone(TZ);
  const month = now.minus({ months: 1 }).startOf("month");
  const pKey = month.toFormat("yyyy-MM");
  /* A weekday of last month at a clinic hour; skips Friday, the clinic's day off. */
  const workday = (n: number) => {
    let d = month.plus({ days: n });
    while (d.weekday === 5) d = d.plus({ days: 1 });
    return d;
  };
  const at = (d: DateTime, h: number, m = 0) => d.set({ hour: h, minute: m, second: 0, millisecond: 0 });

  const clinicId = (
    await db.query(
      `insert into clinics (name, name_ar, slug, default_locale, timezone, currency, dental_billing_since)
       values ('QA Reports','عيادة التقارير',$1,'ar',$2,'JOD','2020-01-01') returning id`,
      [slug, TZ]
    )
  ).rows[0].id as string;

  const hash = bcrypt.hashSync("password123", 10);
  const user = async (key: string, name: string) =>
    (await db.query(`insert into users (email, password_hash, full_name, locale) values ($1,$2,$3,'ar') returning id`, [`${key}-${slug}@test.local`, hash, name])).rows[0]
      .id as string;
  const member = async (userId: string, role: string, isOwner: boolean, permissions: unknown) =>
    (
      await db.query(
        `insert into clinic_members (clinic_id, user_id, role, is_owner, permissions) values ($1,$2,$3,$4,$5::jsonb) returning id`,
        [clinicId, userId, role, isOwner, JSON.stringify(permissions)]
      )
    ).rows[0].id as string;

  const ownerU = await user("owner", "مالكة التقارير");
  const drAU = await user("dra", "د. أمل الأولى");
  const drBU = await user("drb", "د. باسل الثاني");
  const partnerU = await user("partner", "د. شريك المال");
  const deskU = await user("desk", "استقبال التقارير");
  const nobodyU = await user("nobody", "موظف بلا تقارير");
  const legacyU = await user("legacy", "د. علامة قديمة");

  await member(ownerU, "other", true, { level: "full" });
  const drA = await member(drAU, "doctor", false, {
    level: "custom",
    caps: { dashboard: true, calendar: true, patients: true, documents: true, earnings: true },
  });
  const drB = await member(drBU, "doctor", false, { level: "custom", caps: { dashboard: true, calendar: true, patients: true } });
  const partner = await member(partnerU, "doctor", false, {
    level: "custom",
    caps: { dashboard: true, calendar: true, patients: true, reports: true, "invoices.analytics": true },
  });
  await member(deskU, "receptionist", false, {
    level: "custom",
    caps: { dashboard: true, calendar: true, patients: true, invoices: true, "invoices.analytics": true },
  });
  await member(nobodyU, "other", false, { level: "custom", caps: { dashboard: true, calendar: true } });
  const legacy = await member(legacyU, "doctor", false, {
    level: "custom",
    caps: { dashboard: true, calendar: true, patients: true, invoices: true, "invoices.analytics": true },
  });

  let phone = 775600;
  const patient = async (name: string, created: DateTime, referral: string | null = null) =>
    (
      await db.query(
        `insert into patients (clinic_id, full_name, phone_e164, source, referral_source, created_at)
         values ($1,$2,$3,'staff',$4,$5) returning id`,
        [clinicId, name, `+962790${phone++}`, referral, created.toUTC().toISO()]
      )
    ).rows[0].id as string;

  const appt = async (o: {
    patientId: string;
    doctor: string;
    start: DateTime;
    status: string;
    min?: number;
    source?: string;
    walkIn?: boolean;
    board?: { wait: number; room: number };
    cancelledBy?: string;
    reason?: string;
    created?: DateTime;
  }) =>
    (
      await db.query(
        `insert into appointments (clinic_id, patient_id, doctor_member_id, starts_at, ends_at, status, source, walk_in,
                                   arrived_at, seated_at, finished_at, cancelled_by, cancel_reason, created_at)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) returning id`,
        [
          clinicId,
          o.patientId,
          o.doctor,
          o.start.toUTC().toISO(),
          o.start.plus({ minutes: o.min ?? 30 }).toUTC().toISO(),
          o.status,
          o.source ?? "staff",
          !!o.walkIn,
          o.board ? o.start.minus({ minutes: 2 }).toUTC().toISO() : null,
          o.board ? o.start.minus({ minutes: 2 }).plus({ minutes: o.board.wait }).toUTC().toISO() : null,
          o.board ? o.start.minus({ minutes: 2 }).plus({ minutes: o.board.wait + o.board.room }).toUTC().toISO() : null,
          o.cancelledBy ?? null,
          o.reason ?? null,
          (o.created ?? o.start.minus({ days: 5 })).toUTC().toISO(),
        ]
      )
    ).rows[0].id as string;

  /* ----- the clinic's month ----- */
  const pts: string[] = [];
  for (let i = 0; i < 8; i++) pts.push(await patient(`مريض التقرير ${i + 1}`, month.plus({ days: 1 + i }), i < 3 ? "instagram" : null));
  // Dr A: 12 attended with board stamps (wait 10, room 20), 3 missed, 2 cancelled by the patient, 1 by the clinic.
  for (let i = 0; i < 12; i++) {
    await appt({ patientId: pts[i % 8], doctor: drA, start: at(workday(2 + i), 10 + (i % 3)), status: "completed", board: { wait: 10, room: 20 } });
  }
  for (let i = 0; i < 3; i++) await appt({ patientId: pts[i], doctor: drA, start: at(workday(16 + i), 12), status: "no_show" });
  await appt({ patientId: pts[3], doctor: drA, start: at(workday(19), 9), status: "cancelled", cancelledBy: "patient", reason: "سفر" });
  await appt({ patientId: pts[4], doctor: drA, start: at(workday(20), 9), status: "cancelled", cancelledBy: "patient", reason: "سفر" });
  await appt({ patientId: pts[5], doctor: drA, start: at(workday(21), 9), status: "cancelled", cancelledBy: "staff" });
  // Dr B: 5 attended, one online, one a walk-in, and one at 00:30 Amman time.
  for (let i = 0; i < 3; i++) await appt({ patientId: pts[5 + i], doctor: drB, start: at(workday(3 + i), 14), status: "completed" });
  await appt({ patientId: pts[6], doctor: drB, start: at(workday(9), 15), status: "completed", source: "booking_link" });
  const lateNight = at(workday(10), 0, 30);
  await appt({ patientId: pts[7], doctor: drB, start: lateNight, status: "completed", walkIn: true });

  /* ----- figures ----- */
  console.log("\n[appointments]");
  const period = periodOf(TZ, pKey, null);
  const a = await appointmentsReport(db as never, { clinicId, tz: TZ, period });
  check("attended counts every finished visit", a.attended === 17, String(a.attended));
  check("no-shows are out of attended and missed", a.noShows === 3 && a.decided === 20, `${a.noShows}/${a.decided}`);
  check("cancelled, and who cancelled", a.cancelled === 3 && a.cancelledBy.find((x) => x.key === "patient")?.n === 2, JSON.stringify(a.cancelledBy));
  check("the reason given, grouped", a.reasons[0]?.label === "سفر" && a.reasons[0]?.n === 2, JSON.stringify(a.reasons));
  check(
    "a walk-in and an online booking are told apart",
    a.sources.find((s) => s.key === "walk_in")?.n === 1 && a.sources.find((s) => s.key === "booking_link")?.n === 1,
    JSON.stringify(a.sources)
  );
  const dow = lateNight.weekday % 7;
  check("a visit at 00:30 in Amman is that day's and that hour's", a.heat[dow][0] === 1, `heat[${dow}][0]=${a.heat[dow][0]}`);
  check("the middle wait and time in the room come from the board", a.board.waitN === 12 && Math.round(a.board.waitMin ?? 0) === 10 && Math.round(a.board.roomMin ?? 0) === 20, JSON.stringify(a.board));

  console.log("\n[diary fill]");
  const d1 = workday(22);
  let d2 = d1.plus({ days: 1 });
  while (d2.weekday === 5) d2 = d2.plus({ days: 1 });
  let d3 = d2.plus({ days: 1 });
  while (d3.weekday === 5) d3 = d3.plus({ days: 1 });
  await appt({ patientId: pts[0], doctor: drB, start: at(d1, 9), status: "completed", min: 60 });
  await appt({ patientId: pts[1], doctor: drB, start: at(d1, 11), status: "completed", min: 60 });
  await db.query(`insert into doctor_time_off (clinic_id, member_id, starts_on, ends_on) values ($1,$2,$3,$3)`, [clinicId, drB, d2.toISODate()]);
  await db.query(`update clinics set blocked_dates = $2::jsonb where id = $1`, [clinicId, JSON.stringify([d3.toISODate()])]);
  const fill = (await diaryFill(db as never, { clinicId, tz: TZ, fromDay: d1.toISODate()!, toDay: d3.plus({ days: 1 }).toISODate()!, memberIds: [drB] })).get(drB);
  check("a day off and a closed day are not open time", fill?.days === 1 && fill?.open === 480 && fill?.booked === 120, JSON.stringify(fill));

  console.log("\n[treatments]");
  const mark = async (o: { patientId: string; status: string; site: string; created: DateTime; done?: DateTime; fee?: number; group?: string }) =>
    (
      await db.query(
        `insert into chart_marks (clinic_id, patient_id, chart, site, treatment_key, label, label_ar, look, kind, status, performed_by, fee, done_at, created_at, group_id)
         values ($1,$2,'dental',$3,'crown','Crown','تاج','crown','procedure',$4,$5,$6,$7,$8,$9) returning id`,
        [clinicId, o.patientId, o.site, o.status, drA, o.fee ?? 50, o.done?.toUTC().toISO() ?? null, o.created.toUTC().toISO(), o.group ?? null]
      )
    ).rows[0].id as string;
  const waiting = await patient("ينتظر خطته", now.minus({ days: 60 }));
  const booked = await patient("خطته محجوزة", now.minus({ days: 60 }));
  const coming = await patient("عنده موعد قادم", now.minus({ days: 60 }));
  await mark({ patientId: waiting, status: "planned", site: "16", created: now.minus({ days: 20 }) });
  const bookedMark = await mark({ patientId: booked, status: "planned", site: "26", created: now.minus({ days: 20 }) });
  const ahead = await appt({ patientId: booked, doctor: drA, start: at(now.plus({ days: 3 }), 10), status: "scheduled", created: now });
  await db.query(`insert into appointment_items (clinic_id, appointment_id, mark_id, patient_id) values ($1,$2,$3,$4)`, [clinicId, ahead, bookedMark, booked]);
  await mark({ patientId: coming, status: "planned", site: "36", created: now.minus({ days: 20 }) });
  await appt({ patientId: coming, doctor: drA, start: at(now.plus({ days: 5 }), 10), status: "confirmed", created: now });
  // Done: a single crown, and a three-tooth bridge (one treatment, three units).
  await mark({ patientId: pts[0], status: "done", site: "11", created: workday(4), done: at(workday(4), 11) });
  const bridge = randomUUID();
  for (const site of ["13", "14", "15"]) await mark({ patientId: pts[1], status: "done", site, created: workday(6), done: at(workday(6), 11), group: bridge });
  const tr = await treatmentsReport(db as never, { clinicId, tz: TZ, period, dental: true, documents: false });
  check("a bridge is one treatment done", tr.done === 2, String(tr.done));
  check("planned with nothing booked leaves out booked plans and patients with a visit coming", tr.notBooked.length === 1 && tr.notBooked[0].patientId === waiting, JSON.stringify(tr.notBooked.map((x) => x.name)));
  check("done and not billed: two treatments, the bridge priced by its teeth", tr.unbilled.count === 2 && tr.unbilled.value === 200, `${tr.unbilled.count} · ${tr.unbilled.value}`);

  console.log("\n[messages]");
  for (let i = 0; i < 10; i++) {
    const cv = (
      await db.query(
        `insert into conversations (clinic_id, patient_id, phone_e164, last_message_direction, last_message_at) values ($1,$2,$3,'out',now()) returning id`,
        [clinicId, pts[i % 8], `+962791${100000 + i}`]
      )
    ).rows[0].id;
    const asked = at(workday(3 + i), 11);
    const msg = (dir: string, kind: string, t: DateTime, status: string, error: string | null = null) =>
      db.query(
        `insert into messages (clinic_id, conversation_id, direction, sender_kind, body, status, error, created_at) values ($1,$2,$3,$4,'x',$5,$6,$7)`,
        [clinicId, cv, dir, kind, status, error, t.toUTC().toISO()]
      );
    await msg("in", "patient", asked, "read");
    // An automation in between is not an answer.
    await msg("out", "automation", asked.plus({ minutes: 1 }), "delivered");
    await msg("out", "staff", asked.plus({ minutes: 30 }), "read");
    if (i < 2) await msg("out", "staff", asked.plus({ minutes: 40 }), "failed", "no_whatsapp_account");
  }
  const m = await messagesReport(db as never, { clinicId, tz: TZ, period, automations: true, campaigns: true, ai: false });
  check("the middle reply time leaves automations out", Math.round(m.replies.median ?? 0) === 30, String(m.replies.median));
  check("failures are counted by reason", m.failures[0]?.reason === "noAccount" && m.failures[0]?.n === 2, JSON.stringify(m.failures));

  console.log("\n[permissions]");
  const caps = (raw: unknown, role: "doctor" | "receptionist" | "other") => resolveCapabilities(raw as Record<string, unknown>, { isOwner: false, role });
  const doctorCaps = caps({ level: "custom", caps: { dashboard: true, patients: true } }, "doctor");
  check("a doctor's silence is My work, and nothing clinic-wide", doctorCaps.reports && !doctorCaps["reports.appointments"] && !doctorCaps["invoices.analytics"]);
  check("My work is the doctor's only tab", JSON.stringify(reportTabs({ caps: doctorCaps, role: "doctor", memberId: "x" })) === '["mine"]');
  const deskCaps = caps({ level: "custom", caps: { invoices: true, "invoices.analytics": true } }, "receptionist");
  check("the desk keeps the takings it had, now under Reports", deskCaps.reports && deskCaps["invoices.analytics"]);
  const switched = withSection(capabilitiesFor(["dashboard"]), "reports", true);
  check("switching Reports on ticks no area", switched.reports && !switched["invoices.analytics"] && !switched["reports.team"]);
  const offAgain = withSection({ ...switched, "reports.team": true }, "reports", false);
  check("switching it off takes every area with it", !offAgain["reports.team"] && !offAgain["invoices.analytics"]);

  const migration = fs.readFileSync(path.join(process.cwd(), "migrations", "0130_reports.sql"), "utf8");
  const update = migration.slice(migration.indexOf("update clinic_members"), migration.indexOf(";", migration.indexOf("update clinic_members")) + 1);
  await db.query(update);
  const stale = (await db.query(`select permissions->'caps'->>'invoices.analytics' as v from clinic_members where id = $1`, [legacy])).rows[0].v;
  const kept = (await db.query(`select permissions->'caps'->>'invoices.analytics' as v from clinic_members where id = $1`, [partner])).rows[0].v;
  check("0130 starts a doctor's stale Money tick at no", stale === "false", String(stale));
  // The partner was ticked under the new editor, after the migration — the same statement would clear it, so it runs once, at deploy.
  await db.query(`update clinic_members set permissions = jsonb_set(permissions, '{caps,invoices.analytics}', 'true'::jsonb) where id = $1`, [partner]);
  void kept;

  /* ----- the browser ----- */
  const browser = await chromium.launch();
  const ctx = async (key: string, width = 1360): Promise<{ c: BrowserContext; page: Page }> => {
    const c = await browser.newContext({ viewport: { width, height: 900 } });
    await c.addCookies([{ name: "cos_locale", value: "ar", url: BASE }]);
    const page = await c.newPage();
    page.setDefaultNavigationTimeout(180_000);
    page.setDefaultTimeout(90_000);
    await page.goto(`${BASE}/login`);
    await page.fill('input[name="email"]', `${key}-${slug}@test.local`);
    await page.fill('input[name="password"]', "password123");
    await page.click('button[type="submit"]');
    await page.waitForURL((u) => !u.pathname.includes("login"), { timeout: 120_000, waitUntil: "commit" });
    return { c, page };
  };
  const go = async (page: Page, p: string) => {
    const res = await page.goto(`${BASE}${p}`, { waitUntil: "domcontentloaded" });
    await page.waitForLoadState("networkidle").catch(() => {});
    return res;
  };
  /* Clinic pages stream, so a guard's redirect lands on the client after the shell: wait for the URL, not the network. */
  const land = async (page: Page, p: string, to: (u: URL) => boolean) => {
    await go(page, p);
    await page.waitForURL(to, { timeout: 20_000 }).catch(() => {});
  };
  const errorsOn = (page: Page) => page.locator("text=/Application error|Unhandled Runtime Error|Internal Server Error/").count();
  const R = ar.reports;
  const tabs = ["", "appointments", "patients", "treatments", "money", "team", "messages"];

  try {
    console.log("\n[owner]");
    const o = await ctx("owner");
    for (const tab of tabs) {
      const res = await go(o.page, `/c/${slug}/reports${tab ? `/${tab}` : ""}?p=${pKey}`);
      check(`owner opens ${tab || "the overview"}`, (res?.status() ?? 0) < 400 && (await errorsOn(o.page)) === 0 && o.page.url().includes(`/reports${tab ? `/${tab}` : ""}`), `${res?.status()} ${o.page.url()}`);
      if (SHOTS) await o.page.screenshot({ path: `${SHOTS}/reports-${tab || "overview"}.png`, fullPage: true });
    }
    await go(o.page, `/c/${slug}/reports?p=${pKey}`);
    check("the overview opens on what needs attention", (await o.page.locator("[data-insights]").count()) === 1);
    check("…with a card per area", (await o.page.locator("[data-area]").count()) === 6, String(await o.page.locator("[data-area]").count()));
    const strip = (await o.page.locator('[role="tablist"]').first().innerText()).replace(/\s+/g, " ");
    check("the strip names every report", [R.tabs.overview, R.tabs.appointments, R.tabs.money, R.tabs.team, R.tabs.messages].every((w) => strip.includes(w)), strip);
    check("a report tab has no Back link", (await o.page.locator("[data-back]").count()) === 0);
    await go(o.page, `/c/${slug}/reports/appointments?p=${pKey}`);
    const tiles = (await o.page.locator('[data-figure="no-shows"]').innerText()).replace(/\s+/g, " ");
    // The fixtures after the loader checks added visits; the page must agree with the loader as it stands now.
    const a2 = await appointmentsReport(db as never, { clinicId, tz: TZ, period });
    const want = `${Math.round((a2.noShows / a2.decided) * 100)}%`;
    check("the page shows the loader's no-show rate", tiles.includes(want), `${tiles} / ${want}`);
    const old = await go(o.page, `/c/${slug}/analytics?p=${pKey}`);
    check("the old Analytics address leads to Money, period kept", o.page.url().includes(`/reports/money?p=${pKey}`) && (old?.status() ?? 0) < 400, o.page.url());
    const exp = await o.page.request.get(`${BASE}/api/c/${slug}/reports/appointments/export?p=${pKey}&format=csv`);
    const csv = await exp.text();
    check("the owner downloads the appointments, without phone numbers", exp.status() === 200 && csv.includes("سفر") && !csv.includes("+962"), String(exp.status()));
    await o.c.close();

    console.log("\n[a doctor on defaults]");
    const d = await ctx("dra");
    await land(d.page, `/c/${slug}/reports`, (u) => u.pathname.endsWith("/reports/mine"));
    check("lands on My work", d.page.url().includes("/reports/mine"), d.page.url());
    await land(d.page, `/c/${slug}/reports/appointments`, (u) => u.pathname.endsWith("/reports/mine"));
    check("an area URL sends them back to My work", d.page.url().includes("/reports/mine"), d.page.url());
    if (SHOTS) await d.page.screenshot({ path: `${SHOTS}/reports-mine.png`, fullPage: true });
    const html = await d.page.content();
    check("My work never names a colleague", !html.includes("د. باسل الثاني"));
    const dExp = await d.page.request.get(`${BASE}/api/c/${slug}/reports/appointments/export?p=${pKey}&format=csv`);
    check("…nor downloads the clinic's appointments", dExp.status() === 403, String(dExp.status()));
    const pay = await d.page.request.get(`${BASE}/api/c/${slug}/payments/export?format=csv`);
    check("…nor the payments", pay.status() === 403, String(pay.status()));
    await d.c.close();

    console.log("\n[a partner doctor ticked Money]");
    const p = await ctx("partner");
    await go(p.page, `/c/${slug}/reports/money`);
    check("opens Money", (await p.page.locator("[data-finance-analytics]").count()) === 1, p.page.url());
    const pStrip = (await p.page.locator('[role="tablist"]').first().innerText()).replace(/\s+/g, " ");
    check("…beside My work, and nothing else", pStrip.includes(R.tabs.mine) && pStrip.includes(R.tabs.money) && !pStrip.includes(R.tabs.team), pStrip);
    const pPay = await p.page.request.get(`${BASE}/api/c/${slug}/payments/export?format=csv`);
    check("…and downloads the payments", pPay.status() === 200, String(pPay.status()));
    await p.c.close();

    console.log("\n[the desk with a legacy Analytics tick]");
    const k = await ctx("desk");
    await land(k.page, `/c/${slug}/reports`, (u) => u.pathname.endsWith("/reports/money"));
    check("lands on Money", k.page.url().includes("/reports/money"), k.page.url());
    await go(k.page, `/c/${slug}/invoices`);
    check("Finance has no Analytics tab", (await k.page.locator(`a[href="/c/${slug}/analytics"]`).count()) === 0);
    await k.c.close();

    console.log("\n[somebody with no report]");
    const n = await ctx("nobody");
    await go(n.page, `/c/${slug}`);
    check("no Reports in the menu", (await n.page.locator(`a[href^="/c/${slug}/reports"]`).count()) === 0);
    await land(n.page, `/c/${slug}/reports`, (u) => !u.pathname.includes("/reports"));
    check("/reports sends them where they start, without a loop", !n.page.url().includes("/reports"), n.page.url());
    await n.c.close();

    console.log("\n[on a phone]");
    const ph = await ctx("owner", 390);
    for (const tab of tabs) {
      await go(ph.page, `/c/${slug}/reports${tab ? `/${tab}` : ""}?p=${pKey}`);
      const spill = await ph.page.evaluate("document.documentElement.scrollWidth - document.documentElement.clientWidth");
      check(`${tab || "overview"} does not spill sideways at 390px`, Number(spill) <= 1, `${spill}px`);
      if (SHOTS) await ph.page.screenshot({ path: `${SHOTS}/reports-phone-${tab || "overview"}.png`, fullPage: true });
    }
    await ph.c.close();
  } finally {
    await browser.close();
    await db.query(`delete from clinics where id = $1`, [clinicId]);
    await db.query(`delete from users where email like $1`, [`%-${slug}@test.local`]);
    await db.end();
  }

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) {
    for (const f of failures) console.log(`  ✗ ${f}`);
    process.exit(1);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
