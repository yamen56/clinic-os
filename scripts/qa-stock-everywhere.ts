/**
 * Stock for every clinic (0135).
 *
 * Yamen, 2026-12-05: "make the stock usable for all types of clinics not just
 * the aesthetic … completely functional, not just for show — we want the
 * clinics to really benefit from it".
 *
 * A dental clinic with no face chart:
 * - has Stock, and starts it from the usual products for its kind of work;
 * - receives a delivery paid (an expense) and the shelf it already had (none);
 * - says once what each service uses, and the work then takes it by itself:
 *   chart work when it is done, handed back when voided or put back, gone with
 *   it when undone; a service billed on its own when the invoice is made,
 *   handed back when the invoice is cancelled or deleted; a credit note takes
 *   nothing; used with none on hand, the next count settles it;
 * - the doctor's share is not touched by any of it;
 * - counts the shelf, takes things out, and sees what to order, by company,
 *   with the order written out for WhatsApp;
 * - someone without Stock cannot open it; it fits a phone.
 *
 * Run against a warm server.
 */
import { chromium, type Browser, type Page } from "playwright";
import { Client } from "pg";
import type { PoolClient } from "pg";
import bcrypt from "bcryptjs";
import { earningsForDoctor } from "../src/lib/earnings";

const BASE = process.env.APP_URL || "http://localhost:3000";
const PG = `postgres://postgres:postgres@127.0.0.1:${process.env.PG_PORT || 5544}/clinicos`;

let passed = 0;
let failed = 0;
const check = (cond: unknown, m: string, detail = "") => {
  if (cond) {
    passed++;
    console.log(`  ✓ ${m}`);
  } else {
    failed++;
    console.log(`  ✗ ${m}${detail ? ` — ${detail}` : ""}`);
  }
};
async function until(fn: () => Promise<boolean>, ms = 15000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn().catch(() => false)) return true;
    await new Promise((r) => setTimeout(r, 300));
  }
  return false;
}

async function signIn(browser: Browser, email: string, width = 1440): Promise<Page> {
  const ctx = await browser.newContext({ viewport: { width, height: 1000 } });
  await ctx.addCookies([{ name: "cos_locale", value: "en", url: BASE }]);
  const page = await ctx.newPage();
  await page.goto(`${BASE}/login`, { timeout: 180000 });
  await page.fill('input[name="email"]', email);
  await page.fill('input[name="password"]', "password123");
  await page.click('button[type="submit"]');
  await page.waitForURL((u) => !u.pathname.includes("login"), { timeout: 180000, waitUntil: "commit" });
  return page;
}

async function main() {
  const db = new Client({ connectionString: PG });
  await db.connect();
  const c = db as unknown as PoolClient;
  const q = async (sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows;
  const tag = Date.now().toString(36);
  const hash = bcrypt.hashSync("password123", 10);
  const slug = `qastockall${tag}`;
  const [clinic] = await q(
    `insert into clinics (name, slug, specialty, features, timezone) values ('QA Smile', $1, 'dental', '{"dental": true}', 'Asia/Amman') returning id`,
    [slug]
  );
  await q(`insert into whatsapp_sessions (clinic_id) values ($1)`, [clinic.id]);
  await q(`select seed_expense_categories($1)`, [clinic.id]);
  const email = `stockall-doc-${tag}@test.local`;
  const [user] = await q(`insert into users (email, password_hash, full_name, locale) values ($1, $2, 'Dr Smile', 'en') returning id`, [email, hash]);
  const [doc] = await q(
    `insert into clinic_members (clinic_id, user_id, role, is_owner, title, permissions, commission_percent, costs_rule)
     values ($1, $2, 'doctor', true, 'Dr.', '{"level":"full"}', 40, 'shared') returning id`,
    [clinic.id, user.id]
  );
  const deskEmail = `stockall-desk-${tag}@test.local`;
  const [deskUser] = await q(`insert into users (email, password_hash, full_name, locale) values ($1, $2, 'Desk', 'en') returning id`, [deskEmail, hash]);
  await q(
    `insert into clinic_members (clinic_id, user_id, role, permissions) values ($1, $2, 'receptionist', $3)`,
    [clinic.id, deskUser.id, JSON.stringify({ level: "custom", caps: { dashboard: true, calendar: true } })]
  );
  const [patient] = await q(`insert into patients (clinic_id, full_name, phone_e164, source) values ($1, 'Sami Smile', '+962790004343', 'staff') returning id`, [clinic.id]);
  const [filling] = await q(`insert into services (clinic_id, name, duration_min, price) values ($1, 'Composite filling', 30, 50) returning id`, [clinic.id]);
  const [scaling] = await q(`insert into services (clinic_id, name, duration_min, price) values ($1, 'Scaling', 30, 30) returning id`, [clinic.id]);

  const productId = async (name: string) => (await q(`select id from aesthetic_products where clinic_id = $1 and name = $2`, [clinic.id, name]))[0]?.id as string;
  const onHand = async (id: string) => Number((await q(`select coalesce(sum(qty), 0)::float as n from stock_moves where product_id = $1`, [id]))[0].n);
  const movesOf = async (col: "mark_id" | "invoice_item_id", id: string) =>
    q(`select kind, qty::float as qty, reason, service_id from stock_moves where ${col} = $1 order by at, id`, [id]);

  const browser = await chromium.launch();
  const errors: string[] = [];
  try {
    /* ── Every clinic has Stock ─────────────────────────────────────── */
    console.log("Every clinic has Stock");
    const page = await signIn(browser, email);
    page.on("pageerror", (e) => errors.push(e.message));
    const open = async (view = "") => {
      await page.goto(`${BASE}/c/${slug}/stock${view ? `?view=${view}` : ""}`, { timeout: 180000 });
      await page.waitForSelector("[data-stock]", { timeout: 120000 });
    };
    await open();
    check((await page.locator("nav a", { hasText: "Stock" }).count()) > 0, "a dental clinic has Stock in its nav");
    check((await page.locator("[data-stock-empty]").count()) === 1, "an empty shelf says how to start");

    /* ── The usual products ─────────────────────────────────────────── */
    console.log("The usual products");
    await page.locator("[data-stock-starter]").click();
    await page.waitForSelector("[data-starter-item]");
    check((await page.locator("[data-starter-item='Composite resin A2']").count()) === 1, "a dental clinic is offered dental things: composite");
    check((await page.locator("[data-starter-item='Articaine 4% with adrenaline']").count()) === 1, "and anaesthetic carpules");
    check((await page.locator("[data-starter-item*='Botox']").count()) === 0, "and no Botox");
    const offered = await page.locator("[data-starter-item]").count();
    await page.locator("[data-starter-add]").click();
    check(
      await until(async () => Number((await q(`select count(*)::int as n from aesthetic_products where clinic_id = $1`, [clinic.id]))[0].n) === offered),
      `all ${offered} ticked are added`
    );
    const [art] = await q(`select category, unit, pack_size::float as pack, low_stock::float as low from aesthetic_products where clinic_id = $1 and name = 'Articaine 4% with adrenaline'`, [clinic.id]);
    check(art?.category === "medicines" && art?.unit === "carpule" && art?.pack === 50 && art?.low === 20, "each with its kind, unit, pack and when it runs low", JSON.stringify(art));
    const composite = await productId("Composite resin A2");
    const articaine = await productId("Articaine 4% with adrenaline");
    const cotton = await productId("Cotton rolls");
    await until(async () => (await page.locator("[data-stock-product]").count()) === offered);
    check((await page.locator(`[data-stock-product='${composite}']`).innerText()).includes("Clinical materials"), "a card says what kind of thing it is");

    /* ── Deliveries ─────────────────────────────────────────────────── */
    console.log("Deliveries");
    const receive = async (id: string, packs: string, price: string, payment: "paid" | "opening") => {
      await page.locator("[data-stock-receive]").click();
      await page.locator("[data-receive-product]").selectOption(id);
      await page.locator("[data-receive-packs]").fill(packs);
      await page.locator("[data-receive-payment]").selectOption(payment);
      await page.locator("[data-receive-price]").fill(price);
      await page.locator("[data-receive-save]").click();
      await page.waitForSelector("[data-receive-save]", { state: "detached", timeout: 30000 });
    };
    await receive(composite, "5", "12", "paid");
    check(await until(async () => (await onHand(composite)) === 5), "a delivery of 5 syringes puts 5 on the shelf");
    const [paidBatch] = await q(`select expense_id, bill_id from stock_batches where product_id = $1`, [composite]);
    check(!!paidBatch?.expense_id, "and, paid, is a Supplies expense");
    await receive(articaine, "2", "30", "opening");
    check(await until(async () => (await onHand(articaine)) === 100), "the shelf the clinic already had: 2 boxes, 100 carpules");
    const [openBatch] = await q(`select expense_id, bill_id, unit_cost::float as cost from stock_batches where product_id = $1`, [articaine]);
    check(openBatch && !openBatch.expense_id && !openBatch.bill_id, "with no expense: it was paid for before", JSON.stringify(openBatch));
    check(openBatch?.cost === 0.6, "at 30 a box of 50, 0.60 a carpule", String(openBatch?.cost));

    /* ── What each service uses ─────────────────────────────────────── */
    console.log("What each service uses");
    await page.locator("[data-stock-tab='supplies']").click();
    await page.waitForSelector(`[data-supplies-service='${filling.id}']`);
    check(page.url().includes("view=supplies"), "the tab is in the address, so Back returns to it");
    await page.locator(`[data-supplies-service='${filling.id}'] [data-supplies-edit]`).click();
    await page.locator("[data-supplies-add]").click();
    await page.locator("[data-supplies-row='0'] [data-supplies-product]").selectOption(composite);
    await page.locator("[data-supplies-row='0'] [data-supplies-qty]").fill("0.5");
    await page.locator("[data-supplies-add]").click();
    await page.locator("[data-supplies-row='1'] [data-supplies-product]").selectOption(articaine);
    await page.locator("[data-supplies-row='1'] [data-supplies-qty]").fill("1");
    await page.locator("[data-supplies-save]").click();
    check(
      await until(async () => (await q(`select 1 from service_supplies where service_id = $1`, [filling.id])).length === 2),
      "a composite filling uses half a syringe of composite and a carpule"
    );
    check(
      await until(async () => (await page.locator(`[data-supplies-service='${filling.id}'] [data-supplies-summary]`).innerText()).includes("Composite resin A2")),
      "and its row says so"
    );
    await page.locator(`[data-supplies-service='${scaling.id}'] [data-supplies-edit]`).click();
    await page.locator("[data-supplies-add]").click();
    await page.locator("[data-supplies-row='0'] [data-supplies-product]").selectOption(cotton);
    await page.locator("[data-supplies-row='0'] [data-supplies-qty]").fill("4");
    await page.locator("[data-supplies-save]").click();
    check(await until(async () => (await q(`select 1 from service_supplies where service_id = $1`, [scaling.id])).length === 1), "a scaling uses 4 cotton rolls");

    /* ── Chart work takes them ──────────────────────────────────────── */
    console.log("Chart work takes them");
    const mark = async (status: "planned" | "done", chart: "dental" | "general" = "dental", service = filling.id) =>
      (
        await q(
          `insert into chart_marks (clinic_id, patient_id, chart, site, treatment_key, label, label_ar, look, kind, status, fee, service_id, performed_by, recorded_by, done_at)
           values ($1, $2, $3, $4, 'filling', 'Composite filling', 'حشوة', 'filling', 'procedure', $5, 50, $6, $7, $8, case when $5 = 'done' then now() end) returning id`,
          [clinic.id, patient.id, chart, chart === "dental" ? "16" : "body", status, service, doc.id, user.id]
        )
      )[0].id as string;
    const done = await mark("done");
    check((await onHand(composite)) === 4.5 && (await onHand(articaine)) === 99, "a filling done takes half a syringe and a carpule", `${await onHand(composite)} / ${await onHand(articaine)}`);
    const took = await movesOf("mark_id", done);
    check(took.every((m) => m.service_id === filling.id && m.kind === "use"), "each taken for the service it was");
    await q(`update chart_marks set voided_at = now() where id = $1`, [done]);
    check((await onHand(composite)) === 5 && (await onHand(articaine)) === 100, "voided, it hands them back");
    check((await movesOf("mark_id", done)).some((m) => m.kind === "return" && m.reason === "voided"), "saying why");
    await q(`update chart_marks set voided_at = null where id = $1`, [done]);
    check((await onHand(composite)) === 4.5, "un-voided, it takes them again");
    await q(`update chart_marks set voided_at = now() where id = $1`, [done]);

    const planned = await mark("planned");
    check((await onHand(composite)) === 5, "planned work takes nothing");
    await q(`update chart_marks set status = 'done', done_at = now() where id = $1`, [planned]);
    check((await onHand(composite)) === 4.5, "done later, it takes then");
    await q(`update chart_marks set status = 'planned', done_at = null where id = $1`, [planned]);
    check((await onHand(composite)) === 5, "put back to planned, it hands them back");
    await q(`update chart_marks set status = 'done', done_at = now() where id = $1`, [planned]);
    await q(`update chart_marks set service_id = $2 where id = $1`, [planned, scaling.id]);
    check((await onHand(composite)) === 5 && (await onHand(cotton)) === -4, "a change of service swaps one's supplies for the other's");
    await q(`delete from chart_marks where id = $1`, [planned]);
    check((await onHand(composite)) === 5 && (await onHand(cotton)) === 0, "undone, its moves go with it");
    check((await q(`select 1 from stock_moves where mark_id = $1`, [planned])).length === 0, "leaving no trace on the shelf");

    const general = await mark("done", "general", scaling.id);
    check((await onHand(cotton)) === -4, "general-chart work takes too: 4 cotton rolls, with none on hand");
    check((await q(`select 1 from stock_moves where mark_id = $1 and batch_id is null`, [general])).length === 1, "recorded as used with none on hand");

    /* ── Billed on its own ──────────────────────────────────────────── */
    console.log("Billed on its own");
    const bill = async () => {
      await page.goto(`${BASE}/c/${slug}/invoices/new?patient=${patient.id}`, { timeout: 180000 });
      await page.getByRole("button", { name: /Scaling/ }).first().click({ timeout: 120000 });
      await page.getByRole("button", { name: "Create", exact: true }).click();
      await page.waitForURL((u) => /\/invoices\/[0-9a-f-]{36}$/.test(u.pathname), { timeout: 60000 });
      return new URL(page.url()).pathname.split("/").pop()!;
    };
    const inv = await bill();
    const [item] = await q(`select id from invoice_items where invoice_id = $1`, [inv]);
    check((await movesOf("invoice_item_id", item.id)).reduce((s, m) => s + m.qty, 0) === -4, "a scaling billed on its own takes its 4 cotton rolls");
    check((await onHand(cotton)) === -8, "8 used now, with none on hand");

    console.log("The doctor's share");
    await q(`insert into payments (clinic_id, invoice_id, patient_id, amount, method) values ($1, $2, $3, 30, 'cash')`, [clinic.id, inv, patient.id]);
    await q(`update invoices set amount_paid = 30, status = 'paid' where id = $1`, [inv]);
    // The line is the doctor's, at the rate on their record (what the builder writes when the doctor is picked).
    await q(
      `insert into invoice_line_doctors (invoice_item_id, clinic_id, doctor_member_id, commission_percent, costs_rule) values ($1, $2, $3, 40, 'shared')`,
      [item.id, clinic.id, doc.id]
    );
    const share = await earningsForDoctor(c, { clinicId: clinic.id, from: new Date("2020-01-01"), to: new Date("2099-01-01") }, doc.id);
    check(Math.abs(share.earned - 12) < 0.005, "the doctor earns 30 × 40% = 12: supplies never touch the share", JSON.stringify(share));

    await q(`update invoices set status = 'void' where id = $1`, [inv]);
    check((await onHand(cotton)) === -4, "cancelled, the invoice hands them back");
    check((await movesOf("invoice_item_id", item.id)).some((m) => m.kind === "return" && m.reason === "invoice cancelled"), "saying why");

    const [cn] = await q(
      `insert into invoices (clinic_id, patient_id, seq, number, status, subtotal, total, credit_note_of) values ($1, $2, 9999, 'CN-QA', 'paid', -30, -30, $3) returning id`,
      [clinic.id, patient.id, inv]
    );
    await q(`insert into invoice_items (clinic_id, invoice_id, description, qty, unit_price, amount, service_id) values ($1, $2, 'Scaling', 1, -30, -30, $3)`, [clinic.id, cn.id, scaling.id]);
    await q(`select stock_take_invoice($1, $2)`, [cn.id, user.id]);
    check((await onHand(cotton)) === -4, "its credit note takes nothing");

    const inv2 = await bill();
    check((await onHand(cotton)) === -8, "billed again, taken again");
    await q(`delete from invoices where id = $1`, [inv2]);
    check((await onHand(cotton)) === -4, "deleted, the invoice hands them back");

    /* ── Counting the shelf ─────────────────────────────────────────── */
    console.log("Counting the shelf");
    await open();
    await page.locator("[data-stock-more]").click();
    await page.getByRole("menuitem", { name: "Count the shelf" }).click();
    await page.waitForSelector("[data-count-list]");
    await page.locator(`[data-count-input='${composite}']`).fill("3");
    await page.locator(`[data-count-input='${cotton}']`).fill("100");
    check((await page.locator(`[data-count-row='${composite}'] [data-count-diff]`).innerText()).includes("2"), "the count shows the difference before it is saved");
    await page.locator("[data-count-save]").click();
    check(await until(async () => (await onHand(composite)) === 3), "counted 3 of 5: the shelf says 3");
    check((await q(`select 1 from stock_moves where product_id = $1 and reason = 'count' and qty = -2`, [composite])).length === 1, "corrected by 2, saying it was a count");
    check(await until(async () => (await onHand(cotton)) === 100), "counted 100 cotton rolls, never received here: the shelf says 100");
    const [counted] = await q(`select note, expense_id, bill_id from stock_batches where product_id = $1`, [cotton]);
    check(counted?.note === "counted" && !counted.expense_id && !counted.bill_id, "a delivery of its own, with no expense", JSON.stringify(counted));
    check(Number((await q(`select coalesce(sum(qty), 0)::float as n from stock_moves where product_id = $1 and batch_id is null`, [cotton]))[0].n) === 0, "and the 4 used with none on hand are settled from it");
    check((await q(`select 1 from audit_log where clinic_id = $1 and action = 'stock.count'`, [clinic.id])).length === 1, "the count is in the Activity log");

    /* ── Taking out ─────────────────────────────────────────────────── */
    console.log("Taking out");
    await page.locator("[data-stock-take-out]").click();
    await page.locator("[data-take-out-product]").selectOption(articaine);
    await page.locator("[data-take-out-qty]").fill("2");
    await page.locator("[data-take-out-reason]").selectOption("waste");
    await page.locator("[data-take-out-save]").click();
    check(await until(async () => (await onHand(articaine)) === 98), "2 carpules taken out as waste");
    check((await q(`select 1 from stock_moves where product_id = $1 and qty = -2 and reason = 'waste'`, [articaine])).length === 1, "saying why");

    /* ── What to order ──────────────────────────────────────────────── */
    console.log("What to order");
    const [co] = await q(`insert into aesthetic_companies (clinic_id, name, phone) values ($1, 'Dent Supply', '0791234567') returning id`, [clinic.id]);
    await q(`update aesthetic_products set company_id = $2, low_stock = 4 where id = $1`, [composite, co.id]);
    await q(`update aesthetic_products set low_stock = 50 where id = $1`, [cotton]);
    await open("order");
    await page.waitForSelector(`[data-order-item='${composite}']`, { timeout: 30000 });
    check((await page.locator(`[data-order-company='${co.id}'] [data-order-item='${composite}']`).count()) === 1, "composite, 3 left of 4, is to order from its company");
    check((await page.locator(`[data-order-item='${cotton}']`).count()) === 0, "cotton rolls, plenty, are not");
    const packs = await page.locator(`[data-order-packs='${composite}']`).inputValue();
    check(packs === "5", "suggesting enough to be back above the line: 5 syringes", packs);
    const wa = (await page.locator(`[data-order-company='${co.id}'] [data-order-whatsapp]`).getAttribute("href")) ?? "";
    check(wa.startsWith("https://wa.me/962791234567?text="), "the order goes to the company's WhatsApp", wa.slice(0, 60));
    check(decodeURIComponent(wa).includes("Composite resin A2") && decodeURIComponent(wa).includes("QA Smile"), "written out: the clinic and what it needs");
    await page.locator(`[data-order-item='${composite}'] [data-order-receive]`).click();
    check((await page.locator("[data-receive-packs]").inputValue()) === "5", "when it comes, the delivery opens with those 5 filled in");
    await page.keyboard.press("Escape");
    check((await page.locator("[data-stock-to-order]").innerText()).includes("1 to order"), "and the page counts what is to order");

    /* ── Who can open it, and on a phone ────────────────────────────── */
    console.log("Who can open it, and on a phone");
    const desk = await signIn(browser, deskEmail);
    await desk.goto(`${BASE}/c/${slug}/stock`, { timeout: 180000 });
    check(await until(async () => !desk.url().includes("/stock"), 30000), "someone without Stock cannot open it");
    await desk.context().close();
    const phone = await signIn(browser, email, 390);
    await phone.goto(`${BASE}/c/${slug}/stock`, { timeout: 180000 });
    await phone.waitForSelector("[data-stock]", { timeout: 120000 });
    const spill = await phone.evaluate("document.documentElement.scrollWidth - window.innerWidth");
    check(Number(spill) <= 0, "the page fits a phone", String(spill));
    await phone.context().close();

    check(errors.length === 0, "no page errors", errors.join(" | "));
  } finally {
    await browser.close();
    await q(`delete from clinics where id = $1`, [clinic.id]).catch((e) => console.log("cleanup:", e.message));
    await q(`delete from users where email like $1`, [`%-${tag}@test.local`]).catch(() => {});
    await db.end();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
