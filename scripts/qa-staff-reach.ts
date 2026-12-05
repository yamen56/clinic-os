/**
 * QA for who may give what on the staff screen (2026-12-05).
 *
 *   npx tsx scripts/qa-staff-reach.ts
 *
 * `settings.staff` can be handed to somebody who is not the owner. Until this
 * change that person could give anybody anything, full access included, or
 * invite a second address of their own with it. Now a member who is not the
 * owner gives only what they hold, and leaves alone anybody who holds more.
 *
 * Also the job defaults and the starting points (lib/permissions
 * ACCESS_PRESETS), and that the editor offers no switch that does nothing in
 * this clinic. The server refusals are proved by rewriting a real save on its
 * way out of the browser, because the screen itself no longer offers them.
 */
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
const SLUG = `qa-reach-${TAG}`;
const PASSWORD = "password123";
const email = (who: string) => `reach-${who}-${TAG}@test.local`;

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

async function signIn(browser: Browser, who: string): Promise<Page> {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  await ctx.addCookies([{ name: "cos_locale", value: "en", url: BASE }]);
  const page = await ctx.newPage();
  await page.goto(`${BASE}/login`, { timeout: 120000 });
  await page.waitForLoadState("networkidle");
  await page.fill('input[name="email"]', email(who));
  await page.fill('input[name="password"]', PASSWORD);
  await page.click('button[type="submit"]');
  await page.waitForURL((u) => !u.pathname.includes("login"), { timeout: 120000 });
  return page;
}

async function openStaff(page: Page) {
  await page.goto(`${BASE}/c/${SLUG}/settings/staff`, { timeout: 120000 });
  await page.waitForLoadState("networkidle");
  await page.waitForSelector("text=QA Junior", { timeout: 60000 });
}

async function openEdit(page: Page, name: string) {
  await page.locator("li", { hasText: name }).getByRole("button", { name: "Edit" }).click();
  await page.getByRole("dialog").waitFor({ timeout: 30000 });
}

async function main() {
  /* ================================================ the rules, without a browser */

  const P = await import("../src/lib/permissions");
  const { maskByFeatures, resolveFeatures } = await import("../src/lib/features");
  const all = P.allCapabilities();
  const licensed = maskByFeatures(all, resolveFeatures({}));
  const managerCaps = P.capabilitiesFor(["dashboard", "calendar", "patients", "documents", "settings", "settings.staff"]);
  const manager = { isOwner: false, full: false, caps: maskByFeatures(managerCaps, resolveFeatures({})) };
  const want = (list: Capability[], level: "full" | "custom" = "custom") => ({ level, caps: P.capabilitiesFor(list) });

  console.log("\n[who may give what]");
  check(P.fitGrant(manager, want([], "full"), null, licensed) === null, "a delegated manager cannot give full access");
  check(
    P.fitGrant(manager, want(["settings", "settings.security"]), null, licensed) === null,
    "…nor Security, which they do not hold"
  );
  check(
    P.fitGrant(manager, want(["patients", "patients.export"]), null, licensed) === null,
    "…nor the whole patient list's export"
  );
  check(P.fitGrant(manager, want(["calendar", "patients"]), null, licensed) !== null, "…but gives what they hold");
  check(
    P.fitGrant({ isOwner: true, full: true, caps: all }, want([], "full"), null, licensed)?.level === "full",
    "the owner gives anything"
  );
  check(
    P.fitGrant({ isOwner: false, full: true, caps: licensed }, want(["settings", "settings.audit"]), null, licensed) !== null,
    "so does somebody the owner put on full access"
  );
  // A clinic with Stock switched off (every clinic has it unless the agency turns it off, 0135).
  const noStock = maskByFeatures(all, resolveFeatures({ stock: false }));
  check(noStock.stock === false, "fixture: Stock is off, so stock grants nothing here");
  const carried = P.fitGrant(manager, want(["calendar"]), P.capabilitiesFor(["calendar", "stock"]), noStock);
  check(carried?.caps.stock === true, "a switch for a module the clinic lacks is carried through, not judged");
  const fresh = P.fitGrant(manager, want(["calendar", "stock"]), null, noStock);
  check(fresh !== null && fresh.caps.stock === false, "…and not handed to somebody new by a manager");
  check(
    !P.withinReach(manager, { full: true, caps: all }, licensed),
    "a colleague on full access is beyond a delegated manager's reach"
  );
  check(
    !P.withinReach(manager, { full: false, caps: P.capabilitiesFor(["calendar", "invoices"]) }, licensed),
    "…and so is one holding a section the manager does not"
  );

  console.log("\n[the job defaults and the starting points]");
  const rec = new Set(P.ROLE_DEFAULTS.receptionist);
  for (const c of ["patients.prescriptions", "invoices.void", "invoices.analytics", "insurance.companies", "settings.services", "settings.whatsapp", "settings.booking"] as const) {
    check(!rec.has(c), `a new receptionist does not start with ${c}`);
  }
  for (const c of ["conversations", "calendar", "patients", "invoices", "insurance.claims", "documents.manage"] as const) {
    check(rec.has(c), `a new receptionist starts with ${c}`);
  }
  check(P.ROLE_DEFAULTS.doctor.includes("documents.manage"), "a new doctor can send a consent form for signing");
  const legacy = P.resolveCapabilities({}, { isOwner: false, role: "receptionist" });
  check(
    legacy["patients.prescriptions"] && legacy["invoices.void"] && legacy["settings.services"],
    "a receptionist row from before access levels keeps exactly what it had"
  );
  for (const [name, list] of Object.entries(P.ACCESS_PRESETS)) {
    const stored = P.toAccessSetting("custom", P.capabilitiesFor(list)).caps;
    const kept = Object.values(stored).filter(Boolean).length;
    check(kept === list.length, `the ${name} starting point holds together (${kept}/${list.length} survive the rules)`);
  }
  check(!P.ACCESS_PRESETS.accountant.includes("patients"), "an accountant starts with the money and no patient files");
  check(
    P.ACCESS_PRESETS.assistant.includes("patients.charts") && !P.ACCESS_PRESETS.assistant.includes("invoices"),
    "an assistant records the visit and takes no money"
  );
  check(
    !P.ACCESS_PRESETS.manager.some((c) =>
      ["patients.export", "patients.prescriptions", "patients.charts", "settings.security", "settings.audit"].includes(c)
    ),
    "a practice manager runs the clinic, but not in a doctor's name, not the export, not Security or the Activity log"
  );
  check(!(P.CAPABILITIES as readonly string[]).includes("settings.support_visits"), "the Support visits switch is gone");

  /* ================================================ the screen and the server */

  const db = new Client({ connectionString: PG });
  await db.connect();
  const hash = bcrypt.hashSync(PASSWORD, 10);
  const clinic = (
    await db.query(`insert into clinics (name, slug, features) values ('QA Reach', $1, '{"stock": false}') returning id`, [SLUG])
  ).rows[0].id as string;
  await db.query(`insert into whatsapp_sessions (clinic_id) values ($1)`, [clinic]);
  const member = async (who: string, name: string, role: string, permissions: object, owner = false) => {
    const u = (
      await db.query(`insert into users (email, password_hash, full_name, locale) values ($1, $2, $3, 'en') returning id`, [
        email(who),
        hash,
        name,
      ])
    ).rows[0].id as string;
    return (
      await db.query(
        `insert into clinic_members (clinic_id, user_id, role, is_owner, permissions) values ($1, $2, $3, $4, $5) returning id`,
        [clinic, u, role, owner, JSON.stringify(permissions)]
      )
    ).rows[0].id as string;
  };
  const custom = (list: Capability[]) => P.toAccessSetting("custom", P.capabilitiesFor(list));
  await member("owner", "QA Owner", "doctor", { level: "full" }, true);
  await member("manager", "QA Manager", "other", custom(["dashboard", "calendar", "patients", "documents", "settings", "settings.staff"]));
  const senior = await member("senior", "QA Senior", "other", { level: "full" });
  const junior = await member("junior", "QA Junior", "receptionist", custom(["dashboard", "calendar"]));
  const permsOf = async (id: string) =>
    (await db.query(`select permissions, active from clinic_members where id = $1`, [id])).rows[0] as {
      permissions: { level: string; caps: Record<string, boolean> };
      active: boolean;
    };

  const browser = await chromium.launch();
  const errors: string[] = [];
  try {
    console.log("\n[a delegated manager on the staff screen]");
    const page = await signIn(browser, "manager");
    page.on("pageerror", (e) => errors.push(e.message));
    await openStaff(page);

    await openEdit(page, "QA Senior");
    const seniorText = await seen(page);
    check(
      seniorText.includes("QA Senior has access you don't have"),
      "a colleague on full access shows why the manager cannot change them"
    );
    check((await page.getByRole("dialog").getByRole("button", { name: "Deactivate" }).count()) === 0, "…and no Deactivate");
    await page.keyboard.press("Escape");

    await openEdit(page, "QA Junior");
    const dialog = page.getByRole("dialog");
    check(await dialog.getByRole("radio", { name: "Full access", exact: true }).isDisabled(), "Full access is not offered to a manager without it");
    const security = dialog.getByRole("switch", { name: "Security and HIPAA mode", exact: true });
    await dialog.getByRole("switch", { name: "Settings", exact: true }).click();
    check(await security.isDisabled(), "Security is shown but cannot be switched on");
    check((await dialog.innerText()).includes("Only the clinic admin can give this"), "…and says who can");
    check((await security.getAttribute("aria-checked")) === "false", "switching Settings on did not tick Security with it");
    check((await dialog.getByRole("switch", { name: "Stock", exact: true }).count()) === 0, "no Stock switch in a clinic with Stock switched off");
    check((await dialog.getByRole("switch", { name: "See their own earnings", exact: true }).count()) === 0, "no Earnings switch for a receptionist");
    await dialog.getByRole("switch", { name: "Documents", exact: true }).click();
    await dialog.getByRole("button", { name: "Save", exact: true }).click();
    await page.waitForSelector("text=Saved", { timeout: 30000 });
    const saved = await permsOf(junior);
    check(saved.permissions.caps.documents === true && saved.permissions.level === "custom", "what the manager holds, they give");

    /*
      The server, with the screen out of the way: the same save, rewritten on
      its way out to ask for full access.
    */
    await page.route(`**/c/${SLUG}/settings/staff`, async (route) => {
      const req = route.request();
      if (req.method() === "POST" && req.headers()["next-action"]) {
        const body = (req.postData() ?? "").replace(/"level":"custom"/g, '"level":"full"');
        return route.continue({ postData: body });
      }
      return route.continue();
    });
    await openEdit(page, "QA Junior");
    await page.getByRole("dialog").getByRole("button", { name: "Save", exact: true }).click();
    await page.waitForSelector("text=Only the clinic admin can do that", { timeout: 30000 }).catch(() => {});
    check((await seen(page)).includes("Only the clinic admin can do that"), "a save rewritten to full access is refused, and says why");
    check((await permsOf(junior)).permissions.level === "custom", "…and the member is still on limited access");
    await page.unroute(`**/c/${SLUG}/settings/staff`);
    await page.keyboard.press("Escape");

    // The invite form, rewritten to ask for Security and the patient export.
    await page.route(`**/c/${SLUG}/settings/staff`, async (route) => {
      const req = route.request();
      if (req.method() === "POST" && req.headers()["next-action"]) {
        const body = (req.postData() ?? "").replace(/"caps":\[/, '"caps":["settings.security","settings.audit","patients.export",');
        return route.continue({ postData: body });
      }
      return route.continue();
    });
    await page.click("[data-add-staff]");
    const add = page.getByRole("dialog");
    await add.locator("input").nth(0).fill("QA Sock Puppet");
    await add.locator('input[type="email"]').fill(email("sock"));
    await add.getByRole("button", { name: "Add", exact: true }).click();
    await page.waitForSelector("text=Only the clinic admin can do that", { timeout: 30000 }).catch(() => {});
    const sock = await db.query(
      `select 1 from clinic_members cm join users u on u.id = cm.user_id where cm.clinic_id = $1 and u.email = $2`,
      [clinic, email("sock")]
    );
    check((await seen(page)).includes("Only the clinic admin can do that"), "an invitation rewritten to carry Security and the export is refused, and says why");
    check(sock.rowCount === 0, "an invitation rewritten to carry Security and the export adds nobody");
    await page.unroute(`**/c/${SLUG}/settings/staff`);
    await page.context().close();

    console.log("\n[the owner's starting points]");
    const owner = await signIn(browser, "owner");
    owner.on("pageerror", (e) => errors.push(e.message));
    await openStaff(owner);
    await openEdit(owner, "QA Junior");
    const od = owner.getByRole("dialog");
    const menu = od.locator("[data-access-start-from]");
    const options = await menu.locator("option").allInnerTexts();
    check(
      ["Receptionist", "Assistant or nurse", "Accountant", "Practice manager"].every((o) => options.includes(o)),
      `the menu offers the work people do (${options.join(", ")})`
    );
    check(options[1] === "Receptionist", "the job's own starting point comes first");
    await menu.selectOption("accountant");
    check((await od.getByRole("switch", { name: "Invoices", exact: true }).getAttribute("aria-checked")) === "true", "Accountant ticks Invoices");
    check((await od.getByRole("switch", { name: "Patients", exact: true }).getAttribute("aria-checked")) === "false", "…and leaves the patient files off");
    check(!(await od.getByRole("radio", { name: "Full access", exact: true }).isDisabled()), "the owner may give full access");
    await owner.keyboard.press("Escape");
    await openEdit(owner, "QA Senior");
    check(!(await seen(owner)).includes("has access you don't have"), "the owner can change anybody");
    await owner.context().close();

    void senior;
    if (errors.length) check(false, `page errors: ${errors.join(" | ")}`);
  } finally {
    await browser.close();
    await db.query(`delete from clinics where id = $1`, [clinic]);
    await db.query(`delete from users where email like $1`, [`reach-%-${TAG}@test.local`]);
    await db.end();
  }
  console.log(`\n${passed} passed, ${failed} failed.`);
  if (failed) process.exit(1);
}

main().catch((e) => {
  console.error(`\n✗ ${(e as Error).message}`);
  process.exit(1);
});
