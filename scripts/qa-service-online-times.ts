/**
 * A service booked online only at set times (migration 0129), and the booking
 * settings it is set in.
 *
 * Yamen, 2026-12-03: "I want a certain service to only appear in a certain
 * time", and "make the editing page of the online booking link more organized".
 *
 * What has to hold:
 *   - the booking page offers a timed service only inside its weekly times and
 *     its first/last days, every other service as before;
 *   - a time outside them is refused when booked, whatever the browser sends;
 *   - a service whose last day has passed is no longer on the page;
 *   - the desk is not held to it;
 *   - Settings → Booking sets it, shows it, and the link editor is in parts.
 *
 *   npx tsx scripts/qa-service-online-times.ts            (SHOTS=dir for screenshots)
 */
import { chromium, devices } from "playwright";
import { Client } from "pg";
import bcrypt from "bcryptjs";
import { DateTime } from "luxon";
import { computeSlots } from "../src/lib/slots";

const BASE = "http://localhost:3000";
const PG = `postgres://postgres:postgres@127.0.0.1:${process.env.PG_PORT || 5544}/clinicos`;
const SHOTS = process.env.SHOTS;
const TZ = "Asia/Amman";

let passed = 0;
const failures: string[] = [];
function check(name: string, ok: boolean, detail = "") {
  if (ok) {
    passed++;
    console.log(`  ok   ${name}${detail ? ` (${detail})` : ""}`);
  } else {
    failures.push(`${name}${detail ? ` — ${detail}` : ""}`);
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

const WEEK = Object.fromEntries(["sun", "mon", "tue", "wed", "thu", "fri", "sat"].map((d) => [d, [["09:00", "17:00"]]]));

async function main() {
  const db = new Client({ connectionString: PG });
  await db.connect();
  const tag = Date.now().toString(36);
  const slug = `qatimes${tag}`;
  const hash = bcrypt.hashSync("password123", 10);

  const clinic = (
    await db.query(
      `insert into clinics (name, name_ar, slug, timezone, working_hours, default_locale)
       values ('QA Times', 'أوقات', $1, $2, $3::jsonb, 'en') returning id`,
      [slug, TZ, JSON.stringify(WEEK)]
    )
  ).rows[0];

  try {
    await db.query(`insert into whatsapp_sessions (clinic_id) values ($1)`, [clinic.id]);
    const doc = (
      await db.query(`insert into users (email, password_hash, full_name) values ($1, 'x', 'Dr Times') returning id`, [`qatimes-${tag}-doc@test.local`])
    ).rows[0];
    const doctor = (
      await db.query(`insert into clinic_members (clinic_id, user_id, role) values ($1, $2, 'doctor') returning id`, [clinic.id, doc.id])
    ).rows[0].id as string;
    const mkService = async (name: string, nameAr: string) =>
      (
        await db.query(
          `insert into services (clinic_id, name, name_ar, duration_min, price, bookable_online)
           values ($1, $2, $3, 30, 20, true) returning id`,
          [clinic.id, name, nameAr]
        )
      ).rows[0].id as string;
    const laser = await mkService("Laser", "ليزر");
    const cleaning = await mkService("Cleaning", "تنظيف");
    const offer = await mkService("December offer", "عرض ديسمبر");
    const gone = await mkService("Summer offer", "عرض الصيف");
    await db.query(
      `insert into booking_links (clinic_id, name, slug, service_ids, min_notice_min, max_days_ahead, require_otp)
       values ($1, 'Main', $2, '{}', 0, 21, false)`,
      [clinic.id, slug]
    );

    const today = DateTime.now().setZone(TZ).startOf("day");
    // The next Tuesday at least two days off, so notice and "today" never matter.
    let tue = today.plus({ days: 2 });
    while (tue.weekday !== 2) tue = tue.plus({ days: 1 });
    const mon = tue.minus({ days: 1 });

    // Laser: Tuesdays 16:00–18:00 only (the clinic shuts at 17:00, so 16:00–17:00 is left).
    await db.query(`update services set online_hours = $2::jsonb where id = $1`, [laser, JSON.stringify({ tue: [["16:00", "18:00"]] })]);
    // The offer: from Tuesday on. The summer one ended yesterday.
    await db.query(`update services set online_from = $2::date where id = $1`, [offer, tue.toISODate()]);
    await db.query(`update services set online_until = $2::date where id = $1`, [gone, today.minus({ days: 1 }).toISODate()]);

    const api = async (path: string) => (await fetch(`${BASE}/api/public/book/${slug}/${path}`)).json();

    console.log("\n[the booking page keeps to a service's times]");
    const days = (await api(`days?serviceId=${laser}`)).counts as Record<string, number>;
    const open = Object.entries(days).filter(([, n]) => n > 0).map(([d]) => d);
    check(
      "laser has times on Tuesdays only",
      open.length > 0 && open.every((d) => DateTime.fromISO(d).weekday === 2),
      open.join(", ")
    );
    const slots = ((await api(`slots?serviceId=${laser}&date=${tue.toISODate()}`)).slots as { startISO: string }[]).map((s) =>
      DateTime.fromISO(s.startISO).setZone(TZ).toFormat("HH:mm")
    );
    check("and on a Tuesday, only inside its hours and the clinic's", slots.join(",") === "16:00,16:30", slots.join(","));
    const monSlots = (await api(`slots?serviceId=${laser}&date=${mon.toISODate()}`)).slots as unknown[];
    check("nothing on a Monday", monSlots.length === 0, String(monSlots.length));
    const cleanDays = (await api(`days?serviceId=${cleaning}`)).counts as Record<string, number>;
    check("a service without times is offered every open day", Object.values(cleanDays).filter((n) => n > 0).length >= 18, String(Object.values(cleanDays).filter((n) => n > 0).length));
    const offerDays = (await api(`days?serviceId=${offer}`)).counts as Record<string, number>;
    const before = Object.entries(offerDays).filter(([d, n]) => d < tue.toISODate()! && n > 0);
    const after = Object.entries(offerDays).filter(([d, n]) => d >= tue.toISODate()! && n > 0);
    check("an offer is not bookable before its first day", before.length === 0 && after.length > 0, `${before.length} before, ${after.length} after`);

    console.log("\n[booking outside the times is refused]");
    const book = async (serviceId: string, at: DateTime) =>
      fetch(`${BASE}/api/public/book/${slug}/start`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        // A number of its own each run: the per-number limits are shared across runs.
        body: JSON.stringify({ serviceId, startISO: at.toUTC().toISO(), fullName: "QA Patient", phone: `+96279${String(Date.now()).slice(-7)}`, locale: "en" }),
      });
    const outside = await book(laser, mon.set({ hour: 10 }));
    const outsideBody = await outside.json().catch(() => ({}));
    check("a Monday laser sent straight to the server is refused", outside.status >= 400 && outsideBody.error === "slot_taken", `${outside.status} ${JSON.stringify(outsideBody)}`);
    const inside = await book(laser, tue.set({ hour: 16 }));
    check("a Tuesday 16:00 laser is booked", inside.status < 300, `${inside.status} ${await inside.text().catch(() => "")}`.slice(0, 160));

    console.log("\n[the desk is not held to it]");
    const desk = await computeSlots(db as never, {
      clinicId: clinic.id,
      tz: TZ,
      clinicHours: WEEK as never,
      blockedDates: [],
      serviceId: laser,
      doctorMemberId: null,
      dateISO: mon.toISODate()!,
      minNoticeMin: 0,
      granularityMin: 30,
      linkDoctorIds: [],
    });
    check("the desk still finds Monday times for laser", desk.length > 0, String(desk.length));
    void doctor;

    console.log("\n[the page lists only what can still be booked]");
    const browser = await chromium.launch();
    try {
      const phone = await browser.newContext({ ...devices["Pixel 7"], locale: "en-GB" });
      const p = await phone.newPage();
      const errors: string[] = [];
      p.on("pageerror", (e) => errors.push(e.message));
      await p.goto(`${BASE}/book/${slug}`, { timeout: 120000 });
      await p.waitForSelector(`[data-service-times='${laser}']`, { timeout: 60000 });
      const body = (await p.locator("body").innerText()).replace(/\s+/g, " ");
      check("a service whose last day has passed is not on the page", !body.includes("Summer offer") && !body.includes("عرض الصيف"));
      const laserLine = await p.locator(`[data-service-times='${laser}']`).innerText();
      check("a timed service says when it can be booked", /Tue|الثلاثاء/.test(laserLine) && /4/.test(laserLine), laserLine);
      check("a service without times says nothing extra", (await p.locator(`[data-service-times='${cleaning}']`).count()) === 0);
      if (SHOTS) await p.screenshot({ path: `${SHOTS}/times-public.png`, fullPage: true });
      check("no page errors on the booking page", errors.length === 0, errors.join(" | "));
      await phone.close();

      console.log("\n[Settings → Booking]");
      const owner = (
        await db.query(`insert into users (email, password_hash, full_name, locale) values ($1, $2, 'QA Owner', 'en') returning id`, [`qatimes-${tag}-owner@test.local`, hash])
      ).rows[0];
      await db.query(
        `insert into clinic_members (clinic_id, user_id, role, is_owner, permissions) values ($1, $2, 'receptionist', true, '{"level":"full"}')`,
        [clinic.id, owner.id]
      );
      for (const [label, ctxOpts] of [
        ["desk", { viewport: { width: 1280, height: 1000 }, locale: "en-GB" }],
        ["phone", { ...devices["Pixel 7"], locale: "en-GB" }],
      ] as const) {
        const ctx = await browser.newContext(ctxOpts);
        await ctx.addCookies([{ name: "cos_locale", value: "en", url: BASE }]);
        const page = await ctx.newPage();
        const errs: string[] = [];
        page.on("pageerror", (e) => errs.push(e.message));
        // A screenshot taken before hydration hides the caret with an inline style, which React reports as a mismatch: that one is Playwright's.
        page.on("console", (m) => m.type() === "error" && !/Failed to load resource|favicon/.test(m.text()) && !(/hydrated/.test(m.text()) && /caret-color/.test(m.text()) && !/^\+ /m.test(m.text())) && errs.push(m.text().slice(0, 4000)));
        await page.goto(`${BASE}/login`, { timeout: 120000 });
        await page.fill('input[name="email"]', `qatimes-${tag}-owner@test.local`);
        await page.fill('input[name="password"]', "password123");
        await page.click('button[type="submit"]');
        await page.waitForURL((u) => !u.pathname.includes("login"), { timeout: 120000 });
        await page.goto(`${BASE}/c/${slug}/settings/booking`, { timeout: 120000 });
        await page.waitForSelector("[data-service-times-card]", { timeout: 60000 });
        // A screenshot hides the caret with an inline style: taken before hydration, React reports it as a mismatch.
        await page.waitForLoadState("networkidle");
        if (SHOTS) await page.screenshot({ path: `${SHOTS}/times-settings-${label}.png`, fullPage: true });

        if (label === "desk") {
          const row = page.locator(`[data-service-times='${laser}']`);
          check("the laser's times are listed", /Tue/.test(await row.innerText()) && (await row.getAttribute("data-timed")) === "true", (await row.innerText()).replace(/\s+/g, " "));
          check("a service without times reads as whenever the clinic is open", /Whenever the clinic is open/.test(await page.locator(`[data-service-times='${cleaning}']`).innerText()));

          // Cleaning: Sundays only, until the end of next month.
          await page.click(`[data-service-times-edit='${cleaning}']`);
          await page.waitForSelector("[data-service-times-editor]");
          await page.click("[data-service-times-editor] [data-choice='set']");
          await page.waitForSelector("[data-service-times-week]");
          // Take every day's hours off but Sunday's (the first row).
          const rows = page.locator("[data-service-times-week] > div > div");
          const n = await rows.count();
          for (let i = 1; i < n; i++) {
            const x = rows.nth(i).getByRole("button", { name: /Delete|حذف/ });
            while ((await x.count()) > 0) await x.first().click();
          }
          // An empty week is refused before it is sent.
          const until = today.plus({ months: 1 }).endOf("month").toISODate()!;
          await page.fill("[data-service-times-until]", until);
          if (SHOTS) await page.screenshot({ path: `${SHOTS}/times-editor-desk.png` });
          await page.click("[data-service-times-save]");
          await page.waitForSelector("[data-service-times-editor]", { state: "detached", timeout: 15000 });
          // The list answers at once; the save lands a moment later.
          let saved: { online_hours: unknown; until: string | null } | undefined;
          for (let i = 0; i < 40; i++) {
            saved = (await db.query(`select online_hours, online_until::text as until from services where id = $1`, [cleaning])).rows[0];
            if (saved?.online_hours) break;
            await page.waitForTimeout(250);
          }
          const hrs = saved?.online_hours as Record<string, unknown[]> | null;
          check(
            "set times are saved: Sunday's hours, the other days closed",
            !!hrs && (hrs.sun?.length ?? 0) === 1 && ["mon", "tue", "wed", "thu", "fri", "sat"].every((d) => (hrs[d]?.length ?? 0) === 0),
            JSON.stringify(hrs)
          );
          check("and the last day", saved?.until === until, String(saved?.until));
          await page.waitForFunction(
            (id) => document.querySelector(`[data-service-times='${id}']`)?.getAttribute("data-timed") === "true",
            cleaning,
            { timeout: 10000 }
          );
          check("the list says so at once", /Sun/.test(await page.locator(`[data-service-times='${cleaning}']`).innerText()));

          // A week with no day at all is refused, with the reason.
          await page.click(`[data-service-times-edit='${cleaning}']`);
          await page.waitForSelector("[data-service-times-week]");
          const x0 = page.locator("[data-service-times-week] > div > div").first().getByRole("button", { name: /Delete|حذف/ });
          while ((await x0.count()) > 0) await x0.first().click();
          await page.click("[data-service-times-save]");
          check("a week with no hours is refused, saying why", await page.getByRole("alert").filter({ hasText: /at least one day/ }).isVisible());
          // Back to whenever the clinic is open.
          await page.click("[data-service-times-editor] [data-choice='any']");
          await page.fill("[data-service-times-until]", "");
          await page.click("[data-service-times-save]");
          await page.waitForSelector("[data-service-times-editor]", { state: "detached", timeout: 15000 });
          let cleared: Record<string, unknown> = {};
          for (let i = 0; i < 40; i++) {
            cleared = (await db.query(`select online_hours, online_from, online_until from services where id = $1`, [cleaning])).rows[0];
            if (!cleared.online_hours && !cleared.online_until) break;
            await page.waitForTimeout(250);
          }
          check("whenever the clinic is open clears it", !cleared.online_hours && !cleared.online_from && !cleared.online_until, JSON.stringify(cleared));

          console.log("\n[the link editor, in parts]");
          await page.click("[data-edit-link]");
          await page.waitForSelector("[data-link-editor]");
          const tabs = await page.getByRole("dialog").getByRole("tab").allInnerTexts();
          check("five parts", tabs.length === 5 && tabs.join("|") === "Link|Doctors & services|Timing|Page|Checks", tabs.join("|"));
          check("it opens on the link itself", (await page.locator("[data-link-editor]").getAttribute("data-link-editor")) === "link" && (await page.locator("[data-link-slug]").inputValue()) === slug);
          if (SHOTS) await page.screenshot({ path: `${SHOTS}/editor-link.png` });
          await page.getByRole("dialog").getByRole("tab", { name: "Doctors & services" }).click();
          // The summer offer is over, so it is not counted: the laser and the December offer.
          check("the services part says which services keep to set times", /^2 of these services/.test(await page.locator("[data-link-timed]").innerText()));
          if (SHOTS) await page.screenshot({ path: `${SHOTS}/editor-offer.png` });
          await page.getByRole("dialog").getByRole("tab", { name: "Timing" }).click();
          const notice = page.getByRole("dialog").locator("input").first();
          await notice.fill("3");
          if (SHOTS) await page.screenshot({ path: `${SHOTS}/editor-timing.png` });
          await page.getByRole("dialog").getByRole("tab", { name: "Page" }).click();
          if (SHOTS) await page.screenshot({ path: `${SHOTS}/editor-page.png` });
          await page.getByRole("dialog").getByRole("tab", { name: "Checks" }).click();
          // Agreement on, with no words: the save is refused and the editor stays on Checks.
          await page.getByRole("dialog").getByRole("switch", { name: "Require agreement before booking" }).click();
          if (SHOTS) await page.screenshot({ path: `${SHOTS}/editor-checks.png` });
          await page.getByRole("dialog").getByRole("tab", { name: "Link" }).click();
          await page.click("[data-save-link]");
          await page.waitForTimeout(1500);
          check(
            "a save refused for a part that is not open brings that part forward",
            (await page.locator("[data-link-editor]").getAttribute("data-link-editor")) === "checks"
          );
          await page.getByRole("dialog").getByRole("switch", { name: "Require agreement before booking" }).click();
          await page.click("[data-save-link]");
          await page.waitForSelector("[data-link-editor]", { state: "detached", timeout: 15000 });
          const link = (await db.query(`select min_notice_min from booking_links where slug = $1`, [slug])).rows[0];
          check("changes from another part are saved with it", link?.min_notice_min === 180, String(link?.min_notice_min));
          let facts = "";
          for (let i = 0; i < 20 && !/3 h notice/.test(facts); i++) {
            if (i) await page.waitForTimeout(250);
            facts = await page.locator(`[data-booking-link="${slug}"] [data-link-facts]`).innerText();
          }
          check("the link's line says its notice", /3 h notice/.test(facts), facts.replace(/\s+/g, " "));
        } else {
          // On a phone: the editor's parts fit, and nothing runs off sideways.
          const wide = await page.evaluate("document.documentElement.scrollWidth - window.innerWidth");
          check("phone: the settings page does not scroll sideways", Number(wide) <= 1, String(wide));
          await page.getByRole("button", { name: /^Edit$/ }).first().tap();
          await page.waitForSelector("[data-link-editor]");
          await page.getByRole("dialog").getByRole("tab", { name: "Timing" }).tap();
          await page.waitForTimeout(400);
          const wide3 = await page.evaluate("document.querySelector('[role=dialog]').scrollWidth - document.querySelector('[role=dialog]').clientWidth");
          check("phone: the link editor does not scroll sideways", Number(wide3) <= 1, String(wide3));
          if (SHOTS) await page.screenshot({ path: `${SHOTS}/editor-timing-phone.png` });
          await page.getByRole("dialog").getByRole("button", { name: "Cancel" }).tap();
          await page.click(`[data-service-times-edit='${laser}']`);
          await page.waitForSelector("[data-service-times-week]");
          await page.waitForTimeout(500);
          if (SHOTS) await page.screenshot({ path: `${SHOTS}/times-editor-phone.png`, fullPage: false });
          const wide2 = await page.evaluate("document.querySelector('[role=dialog]').scrollWidth - document.querySelector('[role=dialog]').clientWidth");
          check("phone: the times editor does not scroll sideways", Number(wide2) <= 1, String(wide2));
        }
        check(`${label}: no page errors in Settings → Booking`, errs.length === 0, errs.join(" | "));
        await ctx.close();
      }
    } finally {
      await browser.close();
    }
  } finally {
    await db.query(`delete from clinics where id = $1`, [clinic.id]);
    await db.query(`delete from users where email like $1`, [`qatimes-${tag}-%`]);
    await db.end();
  }

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) {
    for (const f of failures) console.log(`  - ${f}`);
    process.exit(1);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
