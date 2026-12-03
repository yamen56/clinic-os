/**
 * A service kept to its own hours — "the consultation from 10 to 12 only, not
 * the clinic's whole day" (Yamen, 2026-12-03) — set on the service itself.
 *
 *   - Settings → Services: optional, "whenever the clinic is open" until set;
 *     the form starts from the clinic's week; saved on the service and shown on
 *     its row.
 *   - The booking page offers only those hours.
 *   - Reception: "suggest times" offers only those hours; a time typed outside
 *     them is warned about, and can still be booked.
 *
 *   npx tsx scripts/qa-service-hours.ts
 */
import { chromium } from "playwright";
import { Client } from "pg";
import bcrypt from "bcryptjs";
import { DateTime } from "luxon";

const BASE = "http://localhost:3000";
const PG = `postgres://postgres:postgres@127.0.0.1:${process.env.PG_PORT || 5544}/clinicos`;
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
  const q = async (sql: string, p: unknown[] = []) => (await db.query(sql, p)).rows;
  const tag = Date.now().toString(36);
  const slug = `qahours${tag}`;
  const [clinic] = await q(
    `insert into clinics (name, slug, timezone, working_hours, default_locale) values ('QA Hours', $1, $2, $3::jsonb, 'en') returning id`,
    [slug, TZ, JSON.stringify(WEEK)]
  );
  try {
    await q(`insert into whatsapp_sessions (clinic_id) values ($1)`, [clinic.id]);
    const [u] = await q(`insert into users (email, password_hash, full_name, locale) values ($1, $2, 'QA Owner', 'en') returning id`, [
      `qahours-${tag}@test.local`,
      bcrypt.hashSync("password123", 10),
    ]);
    await q(`insert into clinic_members (clinic_id, user_id, role, is_owner, permissions) values ($1, $2, 'receptionist', true, '{"level":"full"}')`, [clinic.id, u.id]);
    const [du] = await q(`insert into users (email, password_hash, full_name) values ($1, 'x', 'Dr Hours') returning id`, [`qahours-${tag}-doc@test.local`]);
    const [doc] = await q(`insert into clinic_members (clinic_id, user_id, role) values ($1, $2, 'doctor') returning id`, [clinic.id, du.id]);
    const [consult] = await q(
      `insert into services (clinic_id, name, name_ar, duration_min, price, bookable_online) values ($1, 'Consultation', 'استشارة', 30, 20, true) returning id`,
      [clinic.id]
    );
    const [patient] = await q(`insert into patients (clinic_id, full_name, phone_e164, source) values ($1, 'Hana Hours', '+962790008181', 'staff') returning id`, [clinic.id]);
    await q(`insert into booking_links (clinic_id, name, slug, service_ids, min_notice_min, require_otp) values ($1, 'Main', $2, '{}', 0, false)`, [clinic.id, slug]);

    const browser = await chromium.launch();
    try {
      const ctx = await browser.newContext({ viewport: { width: 1360, height: 950 } });
      await ctx.addCookies([{ name: "cos_locale", value: "en", url: BASE }]);
      const page = await ctx.newPage();
      page.setDefaultTimeout(90_000);
      const errors: string[] = [];
      page.on("pageerror", (e) => errors.push(e.message));
      await page.goto(`${BASE}/login`, { timeout: 180000 });
      await page.fill('input[name="email"]', `qahours-${tag}@test.local`);
      await page.fill('input[name="password"]', "password123");
      await page.click('button[type="submit"]');
      await page.waitForURL((x) => !x.pathname.includes("login"), { timeout: 180000 });

      console.log("\n[Settings → Services: Consultation from 10 to 12]");
      await page.goto(`${BASE}/c/${slug}/settings/services`, { timeout: 180000 });
      await page.waitForLoadState("networkidle");
      await page.getByRole("button", { name: "Edit" }).first().click();
      const block = page.locator("[data-service-times-block]");
      await block.waitFor();
      check("it is optional: whenever the clinic is open until set", /Whenever the clinic is open/.test(await block.locator("[data-service-times-summary]").innerText()));
      check("the form waits behind a button", (await block.locator("[data-service-times-editor]").count()) === 0);
      await block.locator("[data-service-times-open]").click();
      await block.locator("[data-choice='set']").click();
      const times = block.locator("[data-service-times-week] input[type='time']");
      check("set times start from the clinic's week", (await times.count()) === 14 && (await times.first().inputValue()) === "09:00", String(await times.count()));
      for (let i = 0; i < 14; i++) await times.nth(i).fill(i % 2 ? "12:00" : "10:00");
      check("the line above says it as it is set", /Every day 10 am–12 pm/.test(await block.locator("[data-service-times-summary]").innerText()), await block.locator("[data-service-times-summary]").innerText());
      await page.getByRole("dialog").getByRole("button", { name: "Save" }).click();
      await page.getByRole("dialog").waitFor({ state: "detached", timeout: 20000 });
      let stored: Record<string, [string, string][]> | null = null;
      for (let i = 0; i < 40 && !stored; i++) {
        stored = (await q(`select online_hours from services where id = $1`, [consult.id]))[0].online_hours;
        if (!stored) await page.waitForTimeout(250);
      }
      check(
        "saved on the service: every day 10:00–12:00",
        !!stored && Object.values(stored).length === 7 && Object.values(stored).every((r) => r.length === 1 && r[0][0] === "10:00" && r[0][1] === "12:00"),
        JSON.stringify(stored)
      );
      const row = page.locator(`[data-service-row-times='${consult.id}']`);
      await row.waitFor({ timeout: 15000 });
      check("its row in the list says so", /10 am–12 pm/.test(await row.innerText()), await row.innerText());
      await page.goto(`${BASE}/c/${slug}/settings/booking`, { timeout: 180000 });
      await page.waitForLoadState("networkidle");
      check("and Booking links → Service times shows the same", /10 am–12 pm/.test(await page.locator(`[data-service-times='${consult.id}']`).innerText()));

      const today = DateTime.now().setZone(TZ).startOf("day");
      const day = today.plus({ days: 2 });

      console.log("\n[the booking page]");
      const pub = await (await fetch(`${BASE}/api/public/book/${slug}/slots?serviceId=${consult.id}&date=${day.toISODate()}`)).json();
      const pubTimes = (pub.slots as { startISO: string }[]).map((s) => DateTime.fromISO(s.startISO).setZone(TZ).toFormat("HH:mm"));
      check("offers only 10:00 to 11:30", pubTimes.join(",") === "10:00,10:30,11:00,11:30", pubTimes.join(","));

      console.log("\n[reception]");
      const sug = await (await page.request.get(`${BASE}/api/c/${slug}/free-slots?service=${consult.id}&limit=12&from=${day.toISODate()}`)).json();
      const sugTimes = (sug.slots as { startISO: string }[]).map((s) => DateTime.fromISO(s.startISO).setZone(TZ).toFormat("HH:mm"));
      check("suggest times offers only 10–12", sugTimes.length > 0 && sugTimes.every((x) => x >= "10:00" && x < "12:00"), sugTimes.join(","));

      await page.goto(`${BASE}/c/${slug}/calendar?patient=${patient.id}`, { timeout: 180000 });
      await page.waitForLoadState("networkidle");
      await page.addStyleTag({ content: "nextjs-portal{display:none!important}" });
      const panel = page.locator('[data-appointment-panel="new"]');
      await panel.waitFor();
      await panel.locator("select[data-add-service]").selectOption(consult.id);
      await panel.locator("select[data-doctor-select]").selectOption(doc.id);
      const noticeAt = async (time: string) => {
        await panel.locator('input[type="date"]').fill(day.toISODate()!);
        await panel.locator('input[type="time"]').fill(time);
        await page.waitForTimeout(1500);
        const el = panel.locator("[data-slot-notice]");
        return (await el.count()) ? { kind: await el.getAttribute("data-slot-notice"), text: (await el.innerText()).replace(/\s+/g, " ") } : null;
      };
      const outside = await noticeAt("15:00");
      check(
        "a time outside 10–12 is warned about, and may still be booked",
        outside?.kind === "service_hours" && /Consultation is offered only 10:00–12:00/.test(outside.text) && /You can still book it/.test(outside.text),
        JSON.stringify(outside)
      );
      const inside = await noticeAt("10:30");
      check("a time inside is not", inside === null, JSON.stringify(inside));
      await noticeAt("15:00");
      await panel.locator("[data-panel-save]").click();
      let booked = 0;
      for (let i = 0; i < 40 && !booked; i++) {
        booked = (await q(`select count(*)::int as n from appointments where clinic_id = $1 and service_id = $2`, [clinic.id, consult.id]))[0].n;
        if (!booked) await page.waitForTimeout(300);
      }
      check("reception books it anyway when they choose to", booked === 1, String(booked));

      console.log("\n[and back to whenever the clinic is open]");
      await page.goto(`${BASE}/c/${slug}/settings/services`, { timeout: 180000 });
      await page.waitForLoadState("networkidle");
      await page.getByRole("button", { name: "Edit" }).first().click();
      await page.locator("[data-service-times-open]").click();
      await page.locator("[data-service-times-block] [data-choice='any']").click();
      await page.getByRole("dialog").getByRole("button", { name: "Save" }).click();
      await page.getByRole("dialog").waitFor({ state: "detached", timeout: 20000 });
      let cleared = false;
      for (let i = 0; i < 40 && !cleared; i++) {
        cleared = (await q(`select online_hours from services where id = $1`, [consult.id]))[0].online_hours === null;
        if (!cleared) await page.waitForTimeout(250);
      }
      check("cleared, the service follows the clinic's hours again", cleared);
      const all = await (await fetch(`${BASE}/api/public/book/${slug}/slots?serviceId=${consult.id}&date=${day.toISODate()}`)).json();
      // The whole day, less the 15:00 reception booked above.
      check("the booking page offers the whole day again", (all.slots as unknown[]).length === 15, String((all.slots as unknown[]).length));

      check("no page errors", errors.length === 0, errors.join(" | "));
    } finally {
      await browser.close();
    }
  } finally {
    await q(`delete from clinics where id = $1`, [clinic.id]);
    await q(`delete from users where email like $1`, [`qahours-${tag}%`]);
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
