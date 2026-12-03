/**
 * The link editor's services: Everything bookable / One section / Pick
 * services, "Skip the service step" and "Patients can pick more than one
 * service" — each from the editor, to the row, to the booking page.
 *
 * Yamen, 2026-12-03: "these things in the editing of the scheduling link are
 * not working properly and don't serve their function". With sections, "Pick
 * services" did nothing (the mode was read back from the row, and nothing
 * picked looks like everything), so a link could never be narrowed to chosen
 * services, and Skip the service step — which needs exactly one — never took.
 *
 *   npx tsx scripts/qa-booking-link-services.ts
 */
import { chromium, type Page } from "playwright";
import { Client } from "pg";
import bcrypt from "bcryptjs";

const BASE = "http://localhost:3000";
const PG = `postgres://postgres:postgres@127.0.0.1:${process.env.PG_PORT || 5544}/clinicos`;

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

async function main() {
  const db = new Client({ connectionString: PG });
  await db.connect();
  const q = async (sql: string, p: unknown[] = []) => (await db.query(sql, p)).rows;
  const tag = Date.now().toString(36);
  const slug = `qalinksvc${tag}`;
  const [clinic] = await q(`insert into clinics (name, slug, timezone, default_locale) values ('QA Link Services', $1, 'Asia/Amman', 'en') returning id`, [slug]);
  try {
    await q(`insert into whatsapp_sessions (clinic_id) values ($1)`, [clinic.id]);
    const [u] = await q(`insert into users (email, password_hash, full_name, locale) values ($1, $2, 'QA Owner', 'en') returning id`, [
      `qalinksvc-${tag}@test.local`,
      bcrypt.hashSync("password123", 10),
    ]);
    await q(`insert into clinic_members (clinic_id, user_id, role, is_owner, permissions) values ($1, $2, 'receptionist', true, '{"level":"full"}')`, [clinic.id, u.id]);
    const [dent] = await q(`insert into service_sections (clinic_id, name, sort) values ($1, 'Dentistry', 1) returning id`, [clinic.id]);
    const [skin] = await q(`insert into service_sections (clinic_id, name, sort) values ($1, 'Skin', 2) returning id`, [clinic.id]);
    const mk = async (name: string, sec: string, online = true) =>
      (await q(`insert into services (clinic_id, name, duration_min, price, bookable_online, section_id) values ($1, $2, 30, 20, $3, $4) returning id`, [clinic.id, name, online, sec]))[0].id as string;
    const cleaning = await mk("Cleaning", dent.id);
    const filling = await mk("Filling", dent.id);
    await mk("Laser", skin.id);
    await mk("Whitening desk only", dent.id, false);
    await q(`insert into booking_links (clinic_id, name, slug, service_ids, require_otp) values ($1, 'Main', $2, '{}', false)`, [clinic.id, slug]);
    const row = async () =>
      (await q(`select service_ids, section_id, skip_service_step, allow_multiple_services from booking_links where slug = $1`, [slug]))[0] as {
        service_ids: string[];
        section_id: string | null;
        skip_service_step: boolean;
        allow_multiple_services: boolean;
      };

    const browser = await chromium.launch();
    try {
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
      await ctx.addCookies([{ name: "cos_locale", value: "en", url: BASE }]);
      const page = await ctx.newPage();
      const errors: string[] = [];
      page.on("pageerror", (e) => errors.push(e.message));
      await page.goto(`${BASE}/login`, { timeout: 180000 });
      await page.fill('input[name="email"]', `qalinksvc-${tag}@test.local`);
      await page.fill('input[name="password"]', "password123");
      await page.click('button[type="submit"]');
      await page.waitForURL((x) => !x.pathname.includes("login"), { timeout: 180000 });

      const d = page.getByRole("dialog");
      const open = async () => {
        await page.goto(`${BASE}/c/${slug}/settings/booking`, { timeout: 180000 });
        await page.waitForLoadState("networkidle");
        await page.click("[data-edit-link]");
        await d.getByRole("tab", { name: "Doctors & services" }).click();
      };
      const save = async () => {
        await page.click("[data-save-link]");
        await page.waitForSelector("[data-link-editor]", { state: "detached", timeout: 20000 });
      };
      const offers = async () => (await d.locator("[data-link-offers]").innerText()).trim();
      const publicPage = async (): Promise<Page> => {
        const p = await ctx.newPage();
        await p.goto(`${BASE}/book/${slug}`, { timeout: 180000 });
        await p.waitForLoadState("networkidle");
        return p;
      };

      console.log("\n[Pick services]");
      await open();
      check("it opens on Everything bookable", (await d.locator("[data-restrict-mode]").getAttribute("data-restrict-mode")) === "all");
      await d.locator("[data-restrict='services']").click();
      check("Pick services is chosen when pressed, with nothing picked yet", (await d.locator("[data-restrict-mode]").getAttribute("data-restrict-mode")) === "services");
      check("and the services to pick from appear", await d.locator("[data-restrict-services]").isVisible());
      const listed = await d.locator("[data-restrict-services] button").allInnerTexts();
      check("only services bookable online are offered", listed.length === 3 && !listed.some((x) => x.includes("Whitening")), listed.join(", "));
      check("with nothing picked it says to pick one", /Pick at least one service/.test(await offers()));
      await page.click("[data-save-link]");
      await page.waitForTimeout(800);
      check("saving with nothing picked is refused, the editor stays open", (await page.locator("[data-link-editor]").count()) === 1);
      check("and nothing was stored", (await row()).service_ids.length === 0);

      await d.locator("[data-restrict-services] button", { hasText: "Cleaning" }).click();
      check("one picked: patients book only it", /Patients book only Cleaning/.test(await offers()), await offers());
      check("Skip the service step is offered", await d.locator("[data-skip-step]").isVisible());
      check("and more-than-one is not, with one service", (await d.locator("[data-allow-multiple]").count()) === 0);
      await d.locator("[data-skip-step]").getByRole("switch").click();
      await save();
      let r = await row();
      check("stored: that one service, no section, skip on", r.service_ids.length === 1 && r.service_ids[0] === cleaning && !r.section_id && r.skip_service_step, JSON.stringify(r));
      let p = await publicPage();
      let body = await p.locator("body").innerText();
      check("the booking page skips the choice and opens on the time", !/Choose a service/.test(body) && /Pick a time|Cleaning/.test(body), body.slice(0, 120).replace(/\s+/g, " "));
      await p.close();

      console.log("\n[reopened, then two services]");
      await open();
      check("reopening shows Pick services with Cleaning picked", (await d.locator("[data-restrict-mode]").getAttribute("data-restrict-mode")) === "services" && /Patients book only Cleaning/.test(await offers()));
      check("and skip still on", (await d.locator("[data-skip-step]").getByRole("switch").getAttribute("aria-checked")) === "true");
      await d.locator("[data-restrict-services] button", { hasText: "Filling" }).click();
      check("two picked: patients choose from both", /choose from 2 services: Cleaning, Filling/.test(await offers()), await offers());
      check("skip is no longer offered", (await d.locator("[data-skip-step]").count()) === 0);
      await d.locator("[data-allow-multiple]").getByRole("switch").click();
      await save();
      r = await row();
      check("stored: both, more-than-one on, skip off (it cannot apply)", r.service_ids.length === 2 && r.allow_multiple_services && !r.skip_service_step, JSON.stringify(r));
      p = await publicPage();
      await p.waitForSelector("[data-multi-services]", { timeout: 30000 }).catch(() => {});
      const toggles = await p.locator("[data-service-toggle]").count();
      check("the booking page lets the patient tick both", toggles === 2, String(toggles));
      await p.close();

      console.log("\n[One section]");
      await open();
      await d.locator("[data-restrict='section']").click();
      const options = await d.locator("[data-restrict-section] option").allInnerTexts();
      check("sections say how many they offer", options.join("|") === "Dentistry · 2|Skin · 1", options.join("|"));
      await d.locator("[data-restrict-section]").selectOption(skin.id);
      check("Skin: patients book only Laser", /Patients book only Laser/.test(await offers()), await offers());
      await save();
      r = await row();
      check("stored: the section, no picked services, more-than-one off", r.section_id === skin.id && r.service_ids.length === 0 && !r.allow_multiple_services, JSON.stringify(r));
      p = await publicPage();
      body = await p.locator("body").innerText();
      check("the booking page offers Laser only", /Laser/.test(body) && !/Cleaning|Filling/.test(body), body.slice(0, 160).replace(/\s+/g, " "));
      await p.close();

      console.log("\n[Everything bookable]");
      await open();
      check("reopening shows One section", (await d.locator("[data-restrict-mode]").getAttribute("data-restrict-mode")) === "section");
      await d.locator("[data-restrict='all']").click();
      check("everything: the three online services", /choose from 3 services/.test(await offers()), await offers());
      await save();
      r = await row();
      check("stored: nothing narrowed", r.service_ids.length === 0 && !r.section_id, JSON.stringify(r));
      p = await publicPage();
      body = await p.locator("body").innerText();
      check("the booking page offers every online service, not the desk-only one", /Dentistry/.test(body) && /Skin/.test(body) && !/Whitening/.test(body), body.slice(0, 160).replace(/\s+/g, " "));
      await p.close();
      void filling;

      check("no page errors", errors.length === 0, errors.join(" | "));
    } finally {
      await browser.close();
    }
  } finally {
    await q(`delete from clinics where id = $1`, [clinic.id]);
    await q(`delete from users where email like $1`, [`qalinksvc-${tag}%`]);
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
