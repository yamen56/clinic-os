/**
 * Settings → Activity log (Phase 6 of the HIPAA work): the audit log, as an
 * owner reads it.
 *
 *   npx tsx scripts/qa-activity-log.ts
 *
 * The rows are written straight into audit_log (inserts are what the
 * append-only trigger allows), so every check knows exactly what the page
 * should show: which rows, under which kind, said how, and never another
 * clinic's.
 *
 * Needs the local stack (`npm run dev:all`, warmed).
 */
import { Client } from "pg";
import { createHash, randomBytes } from "node:crypto";
import { chromium, type Browser, type BrowserContext } from "playwright";
import { DateTime } from "luxon";
import { hashPassword } from "../src/lib/auth";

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

const hashToken = (t: string) => createHash("sha256").update(t).digest("hex");
const CHROME_WIN =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const SAFARI_IPHONE =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1";
/** An action code on screen: `patient.file.view`, `auth.login`. The page must never show one. */
const RAW_CODE = /\b(?:auth|patient|patients|invoice|admin|staff|clinic|activity|appointment)\.[a-z_]+/;

async function main() {
  const db = new Client({ connectionString: PG });
  await db.connect();
  const tag = Date.now().toString(36);
  const email = (who: string) => `qa-actlog-${who}-${tag}@test.local`;
  const password = `Correct-Horse-${tag}`;

  const mkUser = async (who: string, name: string, admin = false) =>
    (
      await db.query(
        `insert into users (email, password_hash, full_name, locale, is_super_admin, admin_permissions)
         values ($1, $2, $3, 'en', $4, case when $4 then '{"level":"full"}'::jsonb else '{}'::jsonb end) returning id`,
        [email(who), hashPassword(password), name, admin]
      )
    ).rows[0].id as string;
  const owner = await mkUser("owner", "Rana Owner");
  const staff = await mkUser("staff", "Sami Desk");
  const elsewhere = await mkUser("elsewhere", "Other Clinic Person");
  const agent = await mkUser("agent", "Agency Agent", true);

  const mkClinic = async (slug: string) =>
    (
      await db.query(`insert into clinics (name, name_ar, slug, default_locale) values ($1, $1, $1, 'en') returning id, timezone`, [slug])
    ).rows[0] as { id: string; timezone: string | null };
  const aSlug = `qaacta${tag}`;
  const A = await mkClinic(aSlug);
  const B = await mkClinic(`qaactb${tag}`);
  const tz = A.timezone || "Asia/Amman";

  const member = (clinic: string, user: string, role: string, perms: object, isOwner = false) =>
    db.query(`insert into clinic_members (clinic_id, user_id, role, is_owner, permissions) values ($1, $2, $3, $4, $5)`, [
      clinic,
      user,
      role,
      isOwner,
      JSON.stringify(perms),
    ]);
  await member(A.id, owner, "other", { level: "full" }, true);
  await member(A.id, staff, "receptionist", { level: "custom", caps: { patients: true, calendar: true } });
  await member(B.id, elsewhere, "other", { level: "full" }, true);

  const patientIn = async (clinic: string, name: string, phone: string) =>
    (
      await db.query(`insert into patients (clinic_id, full_name, phone_e164, source) values ($1, $2, $3, 'staff') returning id`, [
        clinic,
        name,
        phone,
      ])
    ).rows[0].id as string;
  const pA = await patientIn(A.id, "Layla Saleh", "+962790771181");
  const pB = await patientIn(A.id, "Omar Khoury", "+962790771182");
  const pX = await patientIn(B.id, "Hidden Elsewhere", "+962790771183");

  /* The rows. Minutes ago, so the order is known; the batch is older than all of them. */
  const row = (r: {
    clinic: string | null;
    user: string | null;
    action: string;
    minutesAgo: number;
    patient?: string | null;
    ip?: string | null;
    ua?: string | null;
    by?: string | null;
    detail?: object;
  }) =>
    db.query(
      `insert into audit_log (clinic_id, user_id, impersonated_by, action, patient_id, ip, user_agent, detail, created_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, now() - make_interval(mins => $9))`,
      [r.clinic, r.user, r.by ?? null, r.action, r.patient ?? null, r.ip ?? null, r.ua ?? null, JSON.stringify(r.detail ?? {}), r.minutesAgo]
    );
  await row({ clinic: null, user: owner, action: "auth.login", minutesAgo: 1, ip: "203.0.113.7", ua: CHROME_WIN });
  await row({ clinic: null, user: elsewhere, action: "auth.login", minutesAgo: 2, ip: "198.51.100.66", ua: CHROME_WIN });
  await row({ clinic: A.id, user: staff, action: "patient.file.view", minutesAgo: 3, patient: pA, ip: "203.0.113.8", ua: SAFARI_IPHONE });
  await row({ clinic: A.id, user: staff, action: "invoice.create", minutesAgo: 4, patient: pA });
  await row({ clinic: A.id, user: owner, action: "patient.export_all", minutesAgo: 5, detail: { count: 42 } });
  await row({ clinic: A.id, user: agent, action: "admin.impersonate.start", minutesAgo: 6, detail: { reason: "Fixing the calendar" } });
  await row({ clinic: A.id, user: owner, by: agent, action: "patient.note.create", minutesAgo: 7, patient: pA });
  await row({ clinic: A.id, user: owner, action: "staff.add", minutesAgo: 8 });
  await row({ clinic: A.id, user: staff, action: "patient.something_new", minutesAgo: 9, patient: pA });
  await row({ clinic: B.id, user: elsewhere, action: "patient.file.view", minutesAgo: 10, patient: pX });
  // One statement, one transaction: 150 rows that share a single created_at, for the page break.
  await db.query(
    `insert into audit_log (clinic_id, user_id, action, patient_id, created_at)
     select $1, $2, 'patient.file.view', $3, now() - interval '2 hours' from generate_series(1, 150)`,
    [A.id, staff, pB]
  );

  async function makeSession(userId: string, opts: { reauth?: boolean } = {}) {
    const token = randomBytes(32).toString("hex");
    await db.query(
      `insert into sessions (token_hash, user_id, expires_at, last_seen_at, mfa_at, reauth_at)
       values ($1, $2, now() + interval '7 days', now(), now(), case when $3 then now() end)`,
      [hashToken(token), userId, !!opts.reauth]
    );
    return token;
  }
  const get = (token: string, p: string) =>
    fetch(`${BASE}${p}`, { headers: { Cookie: `cos_session=${token}; cos_locale=en` }, redirect: "manual" });
  const page = async (token: string, qs = "") => {
    const res = await get(token, `/c/${aSlug}/settings/activity${qs}`);
    const html = await res.text();
    const groups = [...html.matchAll(/data-activity-row="([a-z]+)"/g)].map((m) => m[1]);
    const older = html.match(/<a[^>]*data-activity-older[^>]*>/)?.[0]?.match(/href="([^"]+)"/)?.[1]?.replace(/&amp;/g, "&") ?? null;
    return { status: res.status, html, groups, older };
  };
  async function contextFor(browser: Browser, token: string, locale = "en"): Promise<BrowserContext> {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    await ctx.addCookies([
      { name: "cos_session", value: token, url: BASE },
      { name: "cos_locale", value: locale, url: BASE },
    ]);
    return ctx;
  }

  const ownerT = await makeSession(owner);
  const ownerReauthT = await makeSession(owner, { reauth: true });
  const staffT = await makeSession(staff, { reauth: true });

  const browser = await chromium.launch();
  try {
    /* ========================================================= who sees */
    console.log("\n[an owner reads the log; the front desk does not]");
    const first = await page(ownerT);
    check("the owner's page answers", first.status === 200, `status ${first.status}`);
    check("a page holds a hundred rows", first.groups.length === 100, `${first.groups.length}`);
    check("and offers older ones", !!first.older);
    const staffPage = await page(staffT);
    check(
      "the front desk gets no log",
      !staffPage.html.includes("data-activity-log") && !staffPage.html.includes('data-activity-row="'),
      `status ${staffPage.status}`
    );
    const staffExport = await get(staffT, `/api/c/${aSlug}/audit/export?format=csv`);
    check("nor its export", staffExport.status === 403, `status ${staffExport.status}`);

    /* ========================================================= what shows */
    console.log("\n[each kind of event lands under its own kind]");
    const count = async (qs: string) => (await page(ownerT, qs)).groups;
    const signin = await count("?group=signin");
    check("sign-ins: the owner's, and not the other clinic's person", signin.length === 1 && signin[0] === "signin", signin.join(","));
    const support = await count("?group=support");
    check(
      "Clinicti support: the visit, and what was done during it",
      support.length === 2 && support.every((g) => g === "support"),
      support.join(",")
    );
    const money = await count("?group=money");
    check("money: the invoice", money.length === 1, money.join(","));
    const exportsG = await count("?group=exports");
    check("exports: the full export", exportsG.length === 1, exportsG.join(","));
    const team = await count("?group=team");
    check("team and settings: the new team member", team.length === 1, team.join(","));
    const records = await count("?group=records");
    check("record changes: the unknown patient action", records.length === 1, records.join(","));
    const opened = await count("?group=opened");
    check("files opened: a page of the 151", opened.length === 100, `${opened.length}`);

    console.log("\n[filters narrow, and nothing crosses clinics]");
    // Support works inside the owner's session, so the note written during the visit is under the owner too, as support.
    const mine = await count(`?person=${owner}`);
    check(
      "one person: the owner's four, sign-in and support visit included",
      mine.length === 4 && mine.includes("signin") && mine.includes("support"),
      mine.join(",")
    );
    const outsider = await count(`?person=${elsewhere}`);
    check("a person from another clinic: nothing", outsider.length === 0, `${outsider.length}`);
    const foreign = await count(`?patient=${pX}`);
    check("a patient from another clinic: nothing", foreign.length === 0, `${foreign.length}`);
    const layla = await count(`?patient=${pA}`);
    check("one patient: her four rows", layla.length === 4, layla.join(","));
    const tomorrow = DateTime.now().setZone(tz).plus({ days: 1 }).toISODate();
    const future = await count(`?from=${tomorrow}`);
    check("from tomorrow: nothing", future.length === 0, `${future.length}`);
    const bad = await page(ownerT, "?group=nonsense&person=not-a-uuid&from=yesterday");
    check("nonsense in the address is ignored, not an error", bad.status === 200 && bad.groups.length === 100, `${bad.status} ${bad.groups.length}`);

    console.log("\n[a page break inside one transaction's rows loses none]");
    const p1 = await page(ownerT, `?patient=${pB}`);
    check("the first page: a hundred of the 150", p1.groups.length === 100, `${p1.groups.length}`);
    const p2 = p1.older ? await page(ownerT, p1.older.slice(p1.older.indexOf("?"))) : null;
    check("the second page: the other fifty", p2?.groups.length === 50, `${p2?.groups.length}`);
    check("and nothing older after them", !!p2 && !p2.older);

    /* ========================================================= export */
    console.log("\n[the export asks for the password, and is itself a line in the log]");
    const noReauth = await get(ownerT, `/api/c/${aSlug}/audit/export?format=csv`);
    const noReauthBody = await noReauth.json().catch(() => ({}));
    check("without the password again it is refused", noReauth.status === 403 && noReauthBody.error === "reauth_required", `${noReauth.status} ${JSON.stringify(noReauthBody)}`);
    const csvRes = await get(ownerReauthT, `/api/c/${aSlug}/audit/export?format=csv&patient=${pA}`);
    const csv = await csvRes.text();
    check("with it, the export answers", csvRes.status === 200, `status ${csvRes.status}`);
    check("in words, not codes", csv.includes("Opened a file or picture") && !RAW_CODE.test(csv), csv.split("\n")[1]?.slice(0, 120));
    check("with the address and the device", csv.includes("203.0.113.8") && csv.includes("Safari · iPhone"));
    check("filtered as asked: one patient only", csv.includes("Layla Saleh") && !csv.includes("Omar Khoury"));
    const xlsx = await get(ownerReauthT, `/api/c/${aSlug}/audit/export?format=xlsx`);
    const xlsxBytes = Buffer.from(await xlsx.arrayBuffer());
    check(
      "Excel too",
      xlsx.status === 200 && /\.xlsx/.test(xlsx.headers.get("content-disposition") ?? "") && xlsxBytes.subarray(0, 2).toString() === "PK",
      xlsx.headers.get("content-disposition") ?? ""
    );
    const logged = (
      await db.query(`select count(*)::int as n from audit_log where clinic_id = $1 and action = 'activity.export' and user_id = $2`, [A.id, owner])
    ).rows[0].n;
    check("each export is logged", logged === 2, `${logged}`);

    /* ========================================================= browser */
    console.log("\n[in a browser]");
    const ctx = await contextFor(browser, ownerT);
    const tab = await ctx.newPage();
    await tab.goto(`${BASE}/c/${aSlug}/settings`, { timeout: 120_000 });
    await tab.waitForLoadState("networkidle");
    check("Settings lists the Activity log for the owner", (await tab.locator("main").innerText()).includes("Activity log"));

    await tab.goto(`${BASE}/c/${aSlug}/settings/activity`, { timeout: 120_000 });
    await tab.waitForSelector("[data-activity-log]");
    const text = await tab.locator("[data-activity-log]").innerText();
    check("an opened file reads as one", text.includes("Opened a file or picture"));
    check("the support visit reads as Clinicti support, with its reason", text.includes("Clinicti support (Agency Agent)") && text.includes("Fixing the calendar"));
    check("what support did names the agent, not whose session it was", !text.includes("Clinicti support (Rana Owner)"));
    check("the full export carries its count", text.includes("Exported every patient") && text.includes("· 42"));
    check("an action with no phrase of its own still reads as words", text.includes("Changed a record") || !RAW_CODE.test(text));
    check("no action code reaches the screen", !RAW_CODE.test(text), text.match(RAW_CODE)?.[0] ?? "");
    check("the sign-in shows the address and the browser", text.includes("Chrome · Windows · 203.0.113.7"));

    await tab.locator("[data-activity-group]").selectOption("signin");
    await tab.waitForURL(/group=signin/, { timeout: 30_000 });
    const ok = await tab
      .waitForFunction("document.querySelectorAll('[data-activity-row]').length === 1", undefined, { timeout: 30_000 })
      .then(() => true)
      .catch(() => false);
    check("choosing a kind narrows the list and the address", ok);

    console.log("\n[a patient's Recent activity leads to the whole trail]");
    await tab.goto(`${BASE}/c/${aSlug}/patients/${pA}`, { timeout: 120_000 });
    await tab.waitForLoadState("networkidle");
    const seeAll = tab.locator("[data-activity-see-all]");
    check("the owner sees See all", (await seeAll.count()) === 1);
    if (await seeAll.count()) {
      await seeAll.click();
      await tab.waitForURL(new RegExp(`settings/activity\\?patient=${pA}`), { timeout: 60_000 });
      await tab.waitForSelector(`[data-activity-patient="${pA}"]`, { timeout: 60_000 });
      const chip = await tab.locator(`[data-activity-patient="${pA}"]`).innerText();
      check("it lands filtered to her, by name", chip.includes("Layla Saleh"), chip);
      // Opening her file just now is a row of its own (patient.view), so four became five.
      const n = await tab.locator("[data-activity-row]").count();
      check("with her rows only", n >= 4 && n <= 6, `${n}`);
    }
    await ctx.close();

    const sctx = await contextFor(browser, staffT);
    const stab = await sctx.newPage();
    await stab.goto(`${BASE}/c/${aSlug}/patients/${pA}`, { timeout: 120_000 });
    await stab.waitForLoadState("networkidle");
    check("the front desk sees no See all", (await stab.locator("[data-activity-see-all]").count()) === 0);
    await sctx.close();

    const actx = await contextFor(browser, ownerT, "ar");
    const atab = await actx.newPage();
    await atab.goto(`${BASE}/c/${aSlug}/settings/activity`, { timeout: 120_000 });
    await atab.waitForSelector("[data-activity-log]");
    const arText = await atab.locator("main").innerText();
    check("in Arabic, it is سجل النشاط", arText.includes("سجل النشاط"));
    check("and an opened file reads in Arabic", arText.includes("فتح ملفاً أو صورة"));
    check("no action code in Arabic either", !RAW_CODE.test(arText), arText.match(RAW_CODE)?.[0] ?? "");
    await actx.close();
  } finally {
    await browser.close();
    await db.query(`delete from clinics where id = any($1::uuid[])`, [[A.id, B.id]]);
    await db.query(`delete from users where email like $1`, [`qa-actlog-%-${tag}@test.local`]);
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
