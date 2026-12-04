/**
 * The lock screen of a HIPAA-mode clinic (migration 0133).
 *
 * The server half is proved by moving `sessions.active_at` in the database and
 * asking the running server. The browser half runs with Playwright's fake
 * clock, so fifteen idle minutes take no time.
 *
 *   npx tsx scripts/qa-idle-lock.ts
 *
 * Needs the local stack (`npm run dev:all`), with no RESEND_API_KEY set.
 */
import { Client } from "pg";
import { createHash, randomBytes } from "node:crypto";
import { chromium, type BrowserContext, type Page } from "playwright";
import { hashPassword, verifyPassword } from "../src/lib/auth";

const BASE = "http://localhost:3000";
const PG = `postgres://postgres:postgres@127.0.0.1:${process.env.PG_PORT || 5544}/clinicos`;
const PIN = "2468";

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
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Polls until fn is true or the time is up; dev compiles a route on its first call. */
async function until(fn: () => Promise<boolean>, ms = 20000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn().catch(() => false)) return true;
    await sleep(300);
  }
  return false;
}

async function main() {
  const db = new Client({ connectionString: PG });
  await db.connect();
  const tag = Date.now().toString(36);
  const password = `Correct-Horse-${tag}`;
  await db.query(`delete from rate_counters where bucket like 'unlock-ip:%' or bucket like 'kiosk:%'`);

  const user = (
    await db.query(
      `insert into users (email, password_hash, full_name, locale, kiosk_pin_hash)
       values ($1, $2, 'QA Lock', 'en', $3) returning id`,
      [`qa-lock-owner-${tag}@test.local`, hashPassword(password), hashPassword(PIN)]
    )
  ).rows[0].id as string;
  const hSlug = `qalockh${tag}`;
  const nSlug = `qalockn${tag}`;
  const mk = async (slug: string, hipaa: boolean) =>
    (
      await db.query(
        `insert into clinics (name, name_ar, slug, hipaa_mode, idle_lock_minutes)
         values ($1, 'قفل', $1, $2, 5) returning id`,
        [slug, hipaa]
      )
    ).rows[0].id as string;
  const H = await mk(hSlug, true);
  const N = await mk(nSlug, false);
  for (const c of [H, N]) {
    await db.query(
      `insert into clinic_members (clinic_id, user_id, role, is_owner, permissions)
       values ($1, $2, 'other', true, '{"level":"full"}')`,
      [c, user]
    );
  }
  const patient = (
    await db.query(
      `insert into patients (clinic_id, full_name, phone_e164, source)
       values ($1, 'Old Name', '+962790000456', 'staff') returning id`,
      [H]
    )
  ).rows[0].id as string;

  async function makeSession() {
    const token = randomBytes(32).toString("hex");
    const r = await db.query(
      `insert into sessions (token_hash, user_id, expires_at, last_seen_at, mfa_at)
       values ($1, $2, now() + interval '7 days', now(), now()) returning id`,
      [hashToken(token), user]
    );
    return { token, id: r.rows[0].id as string };
  }
  const call = (token: string, path: string, body?: unknown) =>
    fetch(`${BASE}${path}`, {
      method: body !== undefined ? "POST" : "GET",
      headers: { Cookie: `cos_session=${token}`, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  const search = (slug: string) => `/api/c/${slug}/patients/search?q=qa`;
  const setActive = (id: string, sql: string) => db.query(`update sessions set active_at = ${sql} where id = $1`, [id]);
  const activeAgo = async (id: string) =>
    (
      await db.query(`select extract(epoch from now() - active_at)::int as s from sessions where id = $1`, [id])
    ).rows[0]?.s as number | undefined;

  const browser = await chromium.launch();
  try {
    /* ================================================= the server */
    console.log("\n[the server locks a HIPAA clinic's idle session]");
    const s1 = await makeSession();
    check("a session in use opens the HIPAA clinic", (await call(s1.token, search(hSlug))).status === 200);
    await setActive(s1.id, `now() - interval '8 minutes'`);
    const locked = await call(s1.token, search(hSlug));
    check("idle past 5 + 2 minutes, it answers 423", locked.status === 423, String(locked.status));
    check("and says locked", ((await locked.json()) as { error?: string }).error === "locked");
    check("the ordinary clinic is not affected", (await call(s1.token, search(nSlug))).status === 200);

    console.log("\n[only a heartbeat moves the clock, and not once locked]");
    const lateBeat = await call(s1.token, `/api/c/${hSlug}/activity`, {});
    check("a late heartbeat gets 423", lateBeat.status === 423, String(lateBeat.status));
    check("and does not revive the session", ((await activeAgo(s1.id)) ?? 0) >= 470);
    await setActive(s1.id, `now() - interval '3 minutes'`);
    await call(s1.token, "/api/me/notifications");
    await call(s1.token, search(hSlug));
    const ac = new AbortController();
    const stream = fetch(`${BASE}/api/c/${hSlug}/events`, { headers: { Cookie: `cos_session=${s1.token}` }, signal: ac.signal }).catch(() => null);
    await sleep(1500);
    ac.abort();
    await stream;
    check("polling, API reads and the event stream leave it alone", ((await activeAgo(s1.id)) ?? 0) >= 175, String(await activeAgo(s1.id)));
    const beat = await call(s1.token, `/api/c/${hSlug}/activity`, {});
    check("a heartbeat in time moves it", beat.status === 200 && ((await activeAgo(s1.id)) ?? 99) < 5);

    console.log("\n[locking by hand, and opening again]");
    await call(s1.token, "/api/me/lock", {});
    check("Lock makes the clinic refuse at once", (await call(s1.token, search(hSlug))).status === 423);
    check("without ending the session", (await call(s1.token, search(nSlug))).status === 200);
    const lefts: number[] = [];
    for (let i = 0; i < 4; i++) {
      const r = (await (await call(s1.token, "/api/me/unlock", { method: "pin", secret: "1111" })).json()) as { left?: number };
      lefts.push(r.left ?? -1);
    }
    check("wrong PINs count down", lefts.join(",") === "4,3,2,1", lefts.join(","));
    const good = await call(s1.token, "/api/me/unlock", { method: "pin", secret: PIN });
    check("the right PIN opens it", good.status === 200);
    check("so the clinic answers again", (await call(s1.token, search(hSlug))).status === 200);
    const f = (await db.query(`select unlock_failures from sessions where id = $1`, [s1.id])).rows[0].unlock_failures;
    check("and the count of wrong tries starts over", f === 0, String(f));
    await call(s1.token, "/api/me/lock", {});
    check("the password opens it too", (await call(s1.token, "/api/me/unlock", { method: "password", secret: password })).status === 200);
    await call(s1.token, "/api/me/lock", {});
    const sent = (await (await call(s1.token, "/api/me/unlock", { sendCode: true })).json()) as { devCode?: string };
    check("so does an emailed code", (await call(s1.token, "/api/me/unlock", { method: "code", secret: sent.devCode ?? "" })).status === 200);

    console.log("\n[five wrong answers end the session]");
    const s2 = await makeSession();
    await call(s2.token, "/api/me/lock", {});
    let last = 0;
    for (let i = 0; i < 5; i++) last = (await call(s2.token, "/api/me/unlock", { method: "password", secret: "nope" })).status;
    check("the fifth signs out", last === 401, String(last));
    check("the session is gone", (await db.query(`select 1 from sessions where id = $1`, [s2.id])).rowCount === 0);
    const trail = (
      await db.query(
        `select array_agg(distinct action) as a from audit_log where user_id = $1 and action like 'auth.unlock.%'`,
        [user]
      )
    ).rows[0].a as string[];
    check("passes, failures and the sign-out are audited", ["auth.unlock.passed", "auth.unlock.failed", "auth.unlock.signed_out"].every((a) => trail.includes(a)), trail.join(","));

    console.log("\n[twelve hours without use is signed out, not locked]");
    const s3 = await makeSession();
    await setActive(s3.id, `now() - interval '13 hours'`);
    const old = await call(s3.token, search(hSlug));
    check("the clinic answers 401", old.status === 401, String(old.status));
    check("and the session is deleted", (await db.query(`select 1 from sessions where id = $1`, [s3.id])).rowCount === 0);

    /* ================================================= the browser */
    const s4 = await makeSession();
    const ctx: BrowserContext = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    await ctx.addCookies([
      { name: "cos_session", value: s4.token, url: BASE },
      { name: "cos_locale", value: "en", url: BASE },
    ]);
    const page: Page = await ctx.newPage();
    await page.clock.install();
    const overlay = (p: Page, state: "on" | "off") =>
      p.waitForSelector(`dialog[data-idle-lock="${state}"]`, { state: "attached", timeout: 30000 }).then(() => true, () => false);

    console.log("\n[the screen locks after the clinic's minutes, and keeps the page]");
    await page.goto(`${BASE}/c/${hSlug}/patients/${patient}`, { timeout: 120000 });
    const nameBox = page.locator('input[aria-label="Full name"]').first();
    await nameBox.waitFor({ timeout: 60000 });
    await page.waitForLoadState("networkidle");
    await page.evaluate("window.__qaMark = 42");
    const dbName = async () =>
      (await db.query(`select full_name from patients where id = $1`, [patient])).rows[0].full_name as string;
    // One save first, so the timed part below doesn't wait on dev compiling the route.
    await nameBox.fill("Warm Up");
    await until(async () => (await dbName()) === "Warm Up", 60000);
    await nameBox.fill("Typed Before Lock");
    await page.clock.fastForward("06:00");
    check("after six idle minutes the lock screen is up", await overlay(page, "on"));
    check("the tab title names no patient", (await page.title()) === "Locked", await page.title());
    check("what was typed was saved first", await until(async () => (await dbName()) === "Typed Before Lock"));
    check("and the server was told", await until(async () => ((await activeAgo(s4.id)) ?? 0) >= 3600), String(await activeAgo(s4.id)));
    check("so an API call from that browser is refused", (await call(s4.token, search(hSlug))).status === 423);
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    check("Escape does not close it", await overlay(page, "on"));

    await page.fill("[data-unlock-input]", "1111");
    await page.click("[data-unlock-submit]");
    await page.locator('dialog [role="alert"]').waitFor({ timeout: 15000 }).catch(() => {});
    const msg = await page.locator('dialog [role="alert"]').innerText().catch(() => "");
    check("a wrong PIN is said so, with the tries left", /4/.test(msg), msg);
    await page.fill("[data-unlock-input]", PIN);
    await page.click("[data-unlock-submit]");
    check("the right PIN takes the lock screen away", await overlay(page, "off"));
    check("the page was never reloaded", (await page.evaluate("window.__qaMark")) === 42);
    check("the field still holds what was typed", (await nameBox.inputValue()) === "Typed Before Lock");
    check("the tab title is back", (await page.title()) !== "Locked", await page.title());
    check("the server opened it too", ((await activeAgo(s4.id)) ?? 99) < 10);

    console.log("\n[every tab locks together]");
    const page2 = await ctx.newPage();
    await page2.goto(`${BASE}/c/${hSlug}/patients`, { timeout: 120000 });
    await page2.waitForLoadState("networkidle");
    await page.click("[data-lock-now]");
    check("Lock in one tab locks the other", await overlay(page2, "on"));
    await page2.fill("[data-unlock-input]", PIN);
    await page2.click("[data-unlock-submit]");
    check("and unlocking the other opens this one", await overlay(page, "off"));

    console.log("\n[a page opened while locked goes to /unlock]");
    await page.click("[data-lock-now]");
    await overlay(page, "on");
    await until(async () => ((await activeAgo(s4.id)) ?? 0) >= 3600);
    const page3 = await ctx.newPage();
    await page3.goto(`${BASE}/c/${hSlug}/patients`, { timeout: 120000 });
    await page3.waitForURL((u) => u.pathname === "/unlock", { timeout: 60000 }).catch(() => {});
    check("it lands on /unlock", new URL(page3.url()).pathname === "/unlock", new URL(page3.url()).pathname);
    await page3.locator("[data-unlock-input]").waitFor({ timeout: 30000 });
    await page3.fill("[data-unlock-input]", PIN);
    await page3.click("[data-unlock-submit]");
    await page3.waitForURL((u) => u.pathname === `/c/${hSlug}/patients`, { timeout: 60000 }).catch(() => {});
    check("unlocking there goes back to the page asked for", new URL(page3.url()).pathname === `/c/${hSlug}/patients`);
    check("and the other tabs open with it", await overlay(page, "off"));
    await page2.close();
    await page3.close();

    console.log("\n[the key that wakes a laptop does not keep it open]");
    // The page clock runs ahead of this process after the jumps above: read it there.
    const pageNow = Number(await page.evaluate("Date.now()"));
    await page.clock.pauseAt(new Date(pageNow + 1000));
    await page.clock.setSystemTime(new Date(pageNow + 10 * 60_000));
    await page.keyboard.press("Shift");
    check("the first key after a long sleep locks it", await overlay(page, "on"));
    await page.clock.resume();
    await page.fill("[data-unlock-input]", PIN);
    await page.click("[data-unlock-submit]");
    await overlay(page, "off");

    console.log("\n[an ordinary clinic has no lock screen]");
    await page.goto(`${BASE}/c/${nSlug}/patients`, { timeout: 120000 });
    await page.waitForLoadState("networkidle");
    check("no lock screen is mounted", (await page.locator("dialog[data-idle-lock]").count()) === 0);
    check("and no Lock button", (await page.locator("[data-lock-now]").count()) === 0);

    console.log("\n[Settings → Security picks the minutes]");
    await page.goto(`${BASE}/c/${hSlug}/settings/security`, { timeout: 120000 });
    await page.waitForSelector('[data-lock-minutes="10"]', { timeout: 60000 });
    await page.click('[data-lock-minutes="10"]');
    await page.locator('[data-lock-minutes="10"][aria-checked="true"]').waitFor({ timeout: 5000 }).catch(() => {});
    check("the choice answers the click", (await page.locator('[data-lock-minutes="10"]').getAttribute("aria-checked")) === "true");
    await sleep(2000);
    const minutes = (await db.query(`select idle_lock_minutes from clinics where id = $1`, [H])).rows[0].idle_lock_minutes;
    check("and is saved", minutes === 10, String(minutes));
    const setAudit = (await db.query(`select count(*)::int as n from audit_log where clinic_id = $1 and action = 'clinic.idle_lock.set'`, [H])).rows[0].n;
    check("and audited", setAudit === 1, String(setAudit));

    console.log("\n[in HIPAA mode a new PIN needs the current PIN or password]");
    await page.goto(`${BASE}/c/${hSlug}/signature`, { timeout: 120000 });
    await page.waitForSelector("[data-pin-current]", { timeout: 60000 });
    const pinInputs = page.locator('input[maxlength="8"]');
    await pinInputs.nth(0).fill("1357");
    await pinInputs.nth(1).fill("1357");
    const saveBtn = page.getByRole("button", { name: "Save" }).last();
    check("without it, Save is not offered", await saveBtn.isDisabled());
    await page.fill("[data-pin-current]", "0000");
    await saveBtn.click();
    await sleep(2500);
    const stillOld = verifyPassword(PIN, (await db.query(`select kiosk_pin_hash from users where id = $1`, [user])).rows[0].kiosk_pin_hash);
    check("a wrong current PIN changes nothing", stillOld);
    await page.fill("[data-pin-current]", password);
    await pinInputs.nth(0).fill("1357");
    await pinInputs.nth(1).fill("1357");
    await saveBtn.click();
    await sleep(2500);
    const newHash = (await db.query(`select kiosk_pin_hash from users where id = $1`, [user])).rows[0].kiosk_pin_hash;
    check("the password lets it change", verifyPassword("1357", newHash));
    const pinAudit = (await db.query(`select array_agg(distinct action) as a from audit_log where user_id = $1 and action like 'auth.pin.%'`, [user])).rows[0].a as string[];
    check("both are audited", ["auth.pin.set", "auth.pin.change_failed"].every((a) => (pinAudit ?? []).includes(a)), (pinAudit ?? []).join(","));

    console.log("\n[Switch user signs out]");
    await page.goto(`${BASE}/c/${hSlug}/patients`, { timeout: 120000 });
    await page.waitForLoadState("networkidle");
    await page.click("[data-lock-now]");
    await overlay(page, "on");
    await page.click("[data-lock-switch]");
    await page.waitForURL((u) => u.pathname.startsWith("/login"), { timeout: 60000 }).catch(() => {});
    check("it lands on the sign-in page", new URL(page.url()).pathname.startsWith("/login"), new URL(page.url()).pathname);
    check("and the session is gone", (await db.query(`select 1 from sessions where id = $1`, [s4.id])).rowCount === 0);
    await ctx.close();
  } finally {
    await browser.close();
    await db.query(`delete from clinics where id = any($1::uuid[])`, [[H, N]]);
    await db.query(`delete from users where id = $1`, [user]);
    await db.end();
  }

  console.log(`\nqa-idle-lock: ${passed} passed, ${failures.length} failed`);
  for (const f of failures) console.log(`  - ${f}`);
  process.exit(failures.length ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
