/**
 * HIPAA mode and the emailed sign-in code (migration 0132).
 *
 * Driven against the running server: sessions are written straight into the
 * database and presented as cookies, and the pages are driven in a browser, so
 * what is proved is the real guard path rather than a copy of it.
 *
 *   npx tsx scripts/qa-mfa.ts
 *
 * Needs the local stack (`npm run dev:all`), with no RESEND_API_KEY set, so the
 * code is shown on the page (`devCode`) instead of emailed.
 */
import { Client } from "pg";
import { createHash, randomBytes } from "node:crypto";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { hashPassword, adminMfaRequired } from "../src/lib/auth";
import { secondStepNeeded } from "../src/lib/mfa";
import { createBranch } from "../src/lib/branches";
import { withSystem } from "../src/lib/db";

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

async function signIn(browser: Browser, email: string, password: string, ctx?: BrowserContext) {
  const context = ctx ?? (await browser.newContext({ viewport: { width: 1280, height: 900 } }));
  if (!ctx) await context.addCookies([{ name: "cos_locale", value: "en", url: BASE }]);
  const page = await context.newPage();
  await page.goto(`${BASE}/login`, { timeout: 120000 });
  await page.waitForLoadState("networkidle");
  await page.fill('input[name="email"]', email);
  await page.fill('input[name="password"]', password);
  await page.click('button[type="submit"]');
  await page.waitForURL((u) => !u.pathname.includes("login"), { timeout: 120000 });
  return page;
}

/** Lands wherever the guards send it: they redirect after the shell flushes. */
async function land(page: Page, url: string, expect: (p: string) => boolean, timeout = 60000) {
  await page.goto(`${BASE}${url}`, { timeout: 120000 });
  await page.waitForURL((u) => expect(u.pathname), { timeout }).catch(() => {});
  return new URL(page.url()).pathname;
}

/** The six digits the page shows in development. */
async function devCode(page: Page, selector: string): Promise<string> {
  const el = page.locator(selector);
  await el.waitFor({ timeout: 60000 });
  return ((await el.innerText()).match(/\d{6}/) ?? [""])[0];
}

async function main() {
  const db = new Client({ connectionString: PG });
  await db.connect();
  const tag = Date.now().toString(36);
  const email = (who: string) => `qa-mfa-${who}-${tag}@test.local`;
  const password = `Correct-Horse-${tag}`;

  // Earlier runs within the hour share these address buckets.
  await db.query(
    `delete from rate_counters where bucket like 'mfa-send-ip:%' or bucket like 'reauth-ip:%' or bucket like 'login%'`
  );

  const mkUser = async (who: string, extra = "") =>
    (
      await db.query(
        `insert into users (email, password_hash, full_name, locale${extra ? ", is_super_admin, admin_permissions" : ""})
         values ($1, $2, $3, 'en'${extra ? ", true, '{\"level\":\"full\"}'" : ""}) returning id`,
        [email(who), hashPassword(password), `QA MFA ${who}`]
      )
    ).rows[0].id as string;
  const owner = await mkUser("owner");
  const owner2 = await mkUser("owner2");
  const staff = await mkUser("staff");
  const admin = await mkUser("admin", "admin");

  const mkClinic = async (slug: string, hipaa: boolean) =>
    (
      await db.query(
        `insert into clinics (name, name_ar, slug, hipaa_mode, hipaa_mode_at)
         values ($1, 'عيادة', $1, $2, case when $2 then now() end) returning id`,
        [slug, hipaa]
      )
    ).rows[0].id as string;
  const hSlug = `qamfah${tag}`;
  const nSlug = `qamfan${tag}`;
  const H = await mkClinic(hSlug, true);
  const N = await mkClinic(nSlug, false);
  const branchSlug = `qamfab${tag}`;
  for (const c of [H, N]) {
    for (const u of [owner, owner2]) {
      await db.query(
        `insert into clinic_members (clinic_id, user_id, role, is_owner, permissions)
         values ($1, $2, 'other', true, '{"level":"full"}')`,
        [c, u]
      );
    }
  }
  await db.query(
    `insert into clinic_members (clinic_id, user_id, role, permissions)
     values ($1, $2, 'receptionist', $3)`,
    [N, staff, JSON.stringify({ level: "custom", caps: { patients: true, calendar: true } })]
  );

  async function makeSession(userId: string, mfa: boolean) {
    const token = randomBytes(32).toString("hex");
    const r = await db.query(
      `insert into sessions (token_hash, user_id, expires_at, last_seen_at, mfa_at)
       values ($1, $2, now() + interval '7 days', now(), case when $3 then now() end) returning id`,
      [hashToken(token), userId, mfa]
    );
    return { token, id: r.rows[0].id as string };
  }
  const call = (token: string, path: string, body?: unknown) =>
    fetch(`${BASE}${path}`, {
      method: body ? "POST" : "GET",
      headers: { Cookie: `cos_session=${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
  const search = (slug: string) => `/api/c/${slug}/patients/search?q=qa`;

  const browser = await chromium.launch();
  try {
    /* ================================================= the API refuses */
    console.log("\n[a HIPAA clinic needs the code; an ordinary one does not]");
    const bare = await makeSession(owner, false);
    const refused = await call(bare.token, search(hSlug));
    const refusedBody = (await refused.json().catch(() => ({}))) as { error?: string };
    check("an API at the HIPAA clinic answers 401", refused.status === 401, String(refused.status));
    check("and says why", refusedBody.error === "mfa_required", String(refusedBody.error));
    check("the same session opens the ordinary clinic", (await call(bare.token, search(nSlug))).status === 200);
    const passedSession = await makeSession(owner, true);
    check("a session that passed the code opens the HIPAA clinic", (await call(passedSession.token, search(hSlug))).status === 200);

    console.log("\n[the bell hides a HIPAA clinic until the code is passed]");
    await db.query(
      `insert into notifications (user_id, clinic_id, kind, title) values ($1, $2, 'test', $3), ($1, $4, 'test', $5)`,
      [owner, H, `secret-h-${tag}`, N, `plain-n-${tag}`]
    );
    const bell = async (token: string) => {
      const j = (await (await call(token, "/api/me/notifications")).json()) as {
        notifications: { title: string }[];
        unread: number;
      };
      return { titles: j.notifications.map((n) => n.title), unread: j.unread };
    };
    const before = await bell(bare.token);
    check("without the code, the HIPAA clinic's notice is not listed", !before.titles.includes(`secret-h-${tag}`));
    check("the ordinary clinic's notice still is", before.titles.includes(`plain-n-${tag}`));
    check("and the unread count leaves it out", before.unread === 1, String(before.unread));
    const after = await bell(passedSession.token);
    check("after the code, both are listed", after.titles.includes(`secret-h-${tag}`) && after.unread === 2, String(after.unread));

    /* ================================================= the code */
    console.log("\n[the code: sent once, stored as a hash, five tries]");
    const s1 = await makeSession(owner, false);
    const sent = (await (await call(s1.token, "/api/me/reauth", { sendCode: true })).json()) as {
      sentTo?: string;
      devCode?: string;
    };
    const code1 = sent.devCode ?? "";
    check("a code is sent", /^\d{6}$/.test(code1), code1);
    check("the address is masked", !!sent.sentTo && !sent.sentTo.includes(email("owner")), sent.sentTo);
    const stored = (await db.query(`select mfa_code_hash from sessions where id = $1`, [s1.id])).rows[0].mfa_code_hash as string;
    check("the database holds a hash, not the code", stored.startsWith("h1:") && !stored.includes(code1));
    const again = (await (await call(s1.token, "/api/me/reauth", { sendCode: true })).json()) as { devCode?: string };
    check("asking again within a minute sends nothing new", !again.devCode);
    const wrong = code1 === "000000" ? "111111" : "000000";
    const lefts: (number | undefined)[] = [];
    for (let i = 0; i < 4; i++) {
      const r = (await (await call(s1.token, "/api/me/reauth", { code: wrong })).json()) as { attemptsLeft?: number };
      lefts.push(r.attemptsLeft);
    }
    check("four wrong codes count down", lefts.join(",") === "4,3,2,1", lefts.join(","));
    const fifth = (await (await call(s1.token, "/api/me/reauth", { code: wrong })).json()) as { error?: string };
    check("the fifth ends the code", fifth.error === "too_many", String(fifth.error));
    const late = await call(s1.token, "/api/me/reauth", { code: code1 });
    check("after that even the right code is refused", late.status === 403);
    const s1Row = (await db.query(`select mfa_at, mfa_code_hash from sessions where id = $1`, [s1.id])).rows[0];
    check("and the session is still not verified", s1Row.mfa_at === null && s1Row.mfa_code_hash === null);

    console.log("\n[a code ten minutes old is expired; a good one passes]");
    const s2 = await makeSession(owner, false);
    const c2 = ((await (await call(s2.token, "/api/me/reauth", { sendCode: true })).json()) as { devCode?: string }).devCode ?? "";
    await db.query(`update sessions set mfa_code_sent_at = now() - interval '11 minutes' where id = $1`, [s2.id]);
    const expired = (await (await call(s2.token, "/api/me/reauth", { code: c2 })).json()) as { error?: string };
    check("an eleven-minute-old code is expired", expired.error === "expired", String(expired.error));
    const c3 = ((await (await call(s2.token, "/api/me/reauth", { sendCode: true })).json()) as { devCode?: string }).devCode ?? "";
    const good = await call(s2.token, "/api/me/reauth", { code: c3 });
    check("a fresh code passes", good.status === 200, String(good.status));
    const s2Row = (await db.query(`select mfa_at, reauth_at from sessions where id = $1`, [s2.id])).rows[0];
    check("the session is stamped verified, and re-authenticated", !!s2Row.mfa_at && !!s2Row.reauth_at);
    check("so the HIPAA clinic opens", (await call(s2.token, search(hSlug))).status === 200);
    const trail = (
      await db.query(
        `select array_agg(distinct action) as a from audit_log where user_id = $1 and action like 'auth.mfa.%'`,
        [owner]
      )
    ).rows[0].a as string[];
    check("sent, failed and passed are all in the audit log", ["auth.mfa.sent", "auth.mfa.failed", "auth.mfa.passed"].every((a) => trail.includes(a)), trail.join(","));

    /* ================================================= signing in */
    console.log("\n[signing in to a HIPAA clinic goes through /verify]");
    const p1 = await signIn(browser, email("owner"), password);
    check("the sign-in lands on /verify", new URL(p1.url()).pathname === "/verify", new URL(p1.url()).pathname);
    const shown = await devCode(p1, "[data-verify-dev]");
    check("the page sends a code on its own", /^\d{6}$/.test(shown), shown);
    check(
      "skipping it does not open the clinic",
      (await land(p1, `/c/${hSlug}`, (p) => p === "/verify")) === "/verify"
    );
    await p1.fill("[data-verify-code]", shown === "000000" ? "111111" : "000000");
    await p1.locator('[role="alert"]').waitFor({ timeout: 30000 }).catch(() => {});
    check("a wrong code is said so, on the page", (await p1.locator('[role="alert"]').count()) > 0);
    await p1.fill("[data-verify-code]", "");
    await p1.fill("[data-verify-code]", shown);
    await p1.waitForURL((u) => u.pathname.startsWith(`/c/${hSlug}`), { timeout: 60000 }).catch(() => {});
    check("the right code opens the clinic", new URL(p1.url()).pathname.startsWith(`/c/${hSlug}`), new URL(p1.url()).pathname);
    const ownerCtx = p1.context();

    console.log("\n[trusting a device skips the code for 30 days]");
    const p2 = await signIn(browser, email("owner"), password);
    const ctx2 = p2.context();
    const code2 = await devCode(p2, "[data-verify-dev]");
    await p2.check("[data-verify-trust]");
    await p2.fill("[data-verify-code]", code2);
    await p2.waitForURL((u) => u.pathname.startsWith("/c/"), { timeout: 60000 }).catch(() => {});
    const devices = (await db.query(`select count(*)::int as n from trusted_devices where user_id = $1`, [owner])).rows[0].n;
    check("one trusted device is recorded", devices === 1, String(devices));
    check("the browser holds its device cookie", (await ctx2.cookies()).some((c) => c.name === "cos_device"));
    await ctx2.clearCookies({ name: "cos_session" });
    const p3 = await signIn(browser, email("owner"), password, ctx2);
    check("signing in again there skips /verify", new URL(p3.url()).pathname !== "/verify", new URL(p3.url()).pathname);
    const newest = (
      await db.query(`select mfa_at from sessions where user_id = $1 order by created_at desc limit 1`, [owner])
    ).rows[0];
    check("and that session starts verified", !!newest.mfa_at);
    await ctx2.close();

    console.log("\n[nobody at an ordinary clinic is asked]");
    const ps = await signIn(browser, email("staff"), password);
    check("a staff member of an ordinary clinic goes straight in", new URL(ps.url()).pathname !== "/verify", new URL(ps.url()).pathname);
    check(
      "and /verify passes them straight on",
      (await land(ps, `/verify?next=${encodeURIComponent(`/c/${nSlug}`)}`, (p) => p !== "/verify")) !== "/verify"
    );
    await land(ps, `/c/${nSlug}/settings/security`, (p) => !p.endsWith("/settings/security"));
    await ps.waitForLoadState("networkidle").catch(() => {});
    check("and without the capability, the switch is not shown", (await ps.locator("[data-hipaa-control]").count()) === 0);
    await ps.context().close();

    /* ================================================= the switch */
    console.log("\n[turning HIPAA mode on needs the owner's code]");
    const sp = await ownerCtx.newPage();
    await sp.goto(`${BASE}/c/${nSlug}/settings/security`, { timeout: 120000 });
    await sp.waitForSelector('[data-hipaa-state="off"]', { timeout: 60000 });
    await sp.click("[data-hipaa-toggle]");
    const onCode = await devCode(sp, "[data-hipaa-dev]");
    await sp.fill("[data-hipaa-code]", onCode === "000000" ? "111111" : "000000");
    await sp.click("[data-hipaa-confirm]");
    await sp.locator('[role="alert"]').waitFor({ timeout: 30000 }).catch(() => {});
    const stillOff = (await db.query(`select hipaa_mode from clinics where id = $1`, [N])).rows[0].hipaa_mode;
    check("a wrong code leaves it off", stillOff === false && (await sp.locator('[role="alert"]').count()) > 0);
    await sp.fill("[data-hipaa-code]", onCode);
    await sp.click("[data-hipaa-confirm]");
    await sp.waitForFunction(
      "document.querySelector('[data-hipaa-toggle]') && !document.querySelector('[data-hipaa-code]')",
      undefined,
      { timeout: 30000 }
    ).catch(() => {});
    const onRow = (await db.query(`select hipaa_mode, hipaa_mode_by from clinics where id = $1`, [N])).rows[0];
    check("the right code turns it on", onRow.hipaa_mode === true && onRow.hipaa_mode_by === owner);
    const onAudit = (await db.query(`select count(*)::int as n from audit_log where clinic_id = $1 and action = 'clinic.hipaa_mode.on'`, [N])).rows[0].n;
    check("it is audited", onAudit === 1, String(onAudit));
    const alerts = async (clinicId: string, userId: string) =>
      (
        await db.query(
          `select count(*)::int as n from notifications where clinic_id = $1 and user_id = $2 and kind = 'security_alert'`,
          [clinicId, userId]
        )
      ).rows[0].n as number;
    check("the other owner is told", (await alerts(N, owner2)) === 1);
    check("the person who did it is not", (await alerts(N, owner)) === 0);

    console.log("\n[turning it off needs the password again]");
    await sp.reload();
    await sp.waitForSelector('[data-hipaa-state="on"]', { timeout: 60000 });
    await sp.click("[data-hipaa-toggle]");
    await sp.fill('input[type="password"]', "not-the-password");
    await sp.click("[data-hipaa-confirm]");
    await sp.locator('[role="alert"]').waitFor({ timeout: 30000 }).catch(() => {});
    check(
      "a wrong password leaves it on",
      (await db.query(`select hipaa_mode from clinics where id = $1`, [N])).rows[0].hipaa_mode === true
    );
    await sp.fill('input[type="password"]', password);
    await sp.click("[data-hipaa-confirm]");
    await sp.waitForFunction("!document.querySelector('input[type=password]')", undefined, { timeout: 30000 }).catch(() => {});
    check(
      "the right password turns it off",
      (await db.query(`select hipaa_mode from clinics where id = $1`, [N])).rows[0].hipaa_mode === false
    );
    check("the other owner is told again", (await alerts(N, owner2)) === 2);
    const offAudit = (await db.query(`select count(*)::int as n from audit_log where clinic_id = $1 and action = 'clinic.hipaa_mode.off'`, [N])).rows[0].n;
    check("and that is audited too", offAudit === 1, String(offAudit));
    await ownerCtx.close();

    /* ================================================= who is asked */
    console.log("\n[who the second step applies to]");
    check("an owner at a HIPAA clinic is asked", await secondStepNeeded(owner, false));
    check("staff at an ordinary clinic are not", !(await secondStepNeeded(staff, false)));
    const envBefore = process.env.ADMIN_MFA;
    process.env.ADMIN_MFA = "1";
    check("ADMIN_MFA=1 asks agency admins", adminMfaRequired() && (await secondStepNeeded(admin, true)));
    process.env.ADMIN_MFA = "0";
    check("ADMIN_MFA=0 does not", !adminMfaRequired() && !(await secondStepNeeded(admin, true)));
    delete process.env.ADMIN_MFA;
    check("in development, unset, it does not", !adminMfaRequired());
    if (envBefore !== undefined) process.env.ADMIN_MFA = envBefore;

    console.log("\n[a new branch of a HIPAA clinic starts in HIPAA mode]");
    const branch = await withSystem((c) =>
      createBranch(c, { mainClinicId: H, name: "QA MFA branch", slug: branchSlug, copy: [], staffUserIds: [] })
    );
    const bRow = (await db.query(`select hipaa_mode, group_id from clinics where id = $1`, [branch.clinicId])).rows[0];
    check("the branch is in HIPAA mode", bRow.hipaa_mode === true);

    /* ================================================= the agency */
    console.log("\n[the agency can turn it off, with a reason the owners see]");
    const pa = await signIn(browser, email("admin"), password);
    await pa.goto(`${BASE}/admin/clinics/${nSlug}`, { timeout: 120000 });
    await pa.waitForLoadState("networkidle");
    check("an ordinary clinic shows no HIPAA card", (await pa.locator("[data-admin-hipaa]").count()) === 0);
    await pa.goto(`${BASE}/admin/clinics/${hSlug}`, { timeout: 120000 });
    await pa.waitForSelector("[data-admin-hipaa-off]", { timeout: 60000 });
    await pa.click("[data-admin-hipaa-off]");
    await pa.fill("[data-admin-hipaa-reason]", "QA: emails are not arriving");
    await pa.click("[data-admin-hipaa-confirm]");
    await pa.locator("[data-admin-hipaa]").waitFor({ state: "detached", timeout: 30000 }).catch(() => {});
    check(
      "the clinic is out of HIPAA mode",
      (await db.query(`select hipaa_mode from clinics where id = $1`, [H])).rows[0].hipaa_mode === false
    );
    const adminAudit = (
      await db.query(
        `select user_id, detail from audit_log where clinic_id = $1 and action = 'clinic.hipaa_mode.off'`,
        [H]
      )
    ).rows[0];
    check(
      "audited against the clinic, with the admin and the reason",
      adminAudit?.user_id === admin && adminAudit?.detail?.reason === "QA: emails are not arriving"
    );
    check("every owner is told", (await alerts(H, owner)) === 1 && (await alerts(H, owner2)) === 1);
    check("the card goes away", (await pa.locator("[data-admin-hipaa]").count()) === 0);
    check("the old bare session now opens the clinic", (await call(bare.token, search(hSlug))).status === 200);
    await pa.context().close();
  } finally {
    await browser.close();
    const ids = (
      await db.query(`select id, group_id from clinics where slug = any($1::text[])`, [[hSlug, nSlug, branchSlug]])
    ).rows;
    await db.query(`delete from clinics where id = any($1::uuid[])`, [ids.map((r) => r.id)]);
    const groups = ids.map((r) => r.group_id).filter(Boolean);
    if (groups.length) await db.query(`delete from clinic_groups where id = any($1::uuid[])`, [groups]);
    await db.query(`delete from users where email like $1`, [`qa-mfa-%-${tag}@test.local`]);
    await db.end();
  }

  console.log(`\nqa-mfa: ${passed} passed, ${failures.length} failed`);
  for (const f of failures) console.log(`  - ${f}`);
  process.exit(failures.length ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
