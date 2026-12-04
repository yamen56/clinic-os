/**
 * The HIPAA-grade hardening every clinic gets (docs/security/, Phase 1).
 *
 * Proven against the running app where a person would meet it, and against
 * the database where only the database can answer:
 *
 *   - the audit log cannot be edited or trimmed, by the app or by a superuser,
 *     yet a deleted user is forgotten and a deleted clinic takes its log along;
 *   - a row records where it came from (the proxy's address, not the client's
 *     claim) and which patient it is about;
 *   - the x-ray label write no longer passes itself off as a read;
 *   - removing somebody's last membership ends their sessions, and an open
 *     live-update stream notices within a minute;
 *   - a browser sign-in records its address; a wrong password and a sign-out
 *     are in the log; signing out empties the browser's unsaved-edit queue;
 *   - one-time codes are stored sealed; the kiosk counts only failures;
 *     phone numbers are masked for logs.
 *
 *   npx tsx scripts/qa-hardening.ts
 *
 * Needs the local stack (`npm run dev:all`), warm.
 */
import { Client } from "pg";
import { createHash, randomBytes } from "node:crypto";
import { chromium } from "playwright";
import { hashPassword, revokeSessionsIfNoAccess } from "../src/lib/auth";
import { sealOtp, otpMatches } from "../src/lib/otp-code";
import { maskPhone } from "../src/lib/phone";
import { audit } from "../src/lib/audit";
import { rateLimitPeek, rateLimitShared } from "../src/lib/rate-limit-shared";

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

async function refused(db: Client, sql: string, params: unknown[]): Promise<boolean> {
  try {
    await db.query("begin");
    await db.query(sql, params);
    await db.query("rollback");
    return false;
  } catch {
    await db.query("rollback").catch(() => {});
    return true;
  }
}

async function main() {
  const db = new Client({ connectionString: PG });
  await db.connect();
  const tag = Date.now().toString(36);
  const password = `Correct-Horse-${tag}`;

  const mkUser = async (who: string) =>
    (
      await db.query(
        `insert into users (email, password_hash, full_name, locale) values ($1, $2, $3, 'en') returning id, email`,
        [`qa-hard-${who}-${tag}@test.local`, hashPassword(password), `QA ${who}`]
      )
    ).rows[0] as { id: string; email: string };
  const owner = await mkUser("owner");
  const staff = await mkUser("staff");
  const twoPlace = await mkUser("two");

  const mkClinic = async (s: string) =>
    (
      await db.query(
        `insert into clinics (name, name_ar, slug) values ($1, 'تجربة', $2) returning id, slug`,
        [`QA Hard ${s}`, `qahard${s}${tag}`]
      )
    ).rows[0] as { id: string; slug: string };
  const clinic = await mkClinic("a");
  const other = await mkClinic("b");

  const member = async (clinicId: string, userId: string, isOwner: boolean) =>
    (
      await db.query(
        `insert into clinic_members (clinic_id, user_id, role, is_owner, permissions)
         values ($1, $2, 'other', $3, '{"level":"full"}') returning id`,
        [clinicId, userId, isOwner]
      )
    ).rows[0].id as string;
  await member(clinic.id, owner.id, true);
  const staffMember = await member(clinic.id, staff.id, false);
  const twoHere = await member(clinic.id, twoPlace.id, false);
  await member(other.id, twoPlace.id, false);

  const patient = (
    await db.query(
      `insert into patients (clinic_id, full_name, phone_e164) values ($1, 'مريض التدقيق', '+962790001122') returning id`,
      [clinic.id]
    )
  ).rows[0].id as string;
  const conversation = (
    await db.query(
      `insert into conversations (clinic_id, patient_id, phone_e164) values ($1, $2, '+962790001122') returning id`,
      [clinic.id, patient]
    )
  ).rows[0].id as string;
  const file = (
    await db.query(
      `insert into patient_files (clinic_id, patient_id, kind, storage_path, file_name, mime_type, size_bytes)
       values ($1, $2, 'xray', $3, 'pano.png', 'image/png', 10) returning id`,
      [clinic.id, patient, `${clinic.id}/qa/pano-${tag}.png`]
    )
  ).rows[0].id as string;

  async function session(userId: string) {
    const token = randomBytes(32).toString("hex");
    const r = await db.query(
      `insert into sessions (token_hash, user_id, expires_at) values ($1, $2, now() + interval '30 days') returning id`,
      [hashToken(token), userId]
    );
    return { token, id: r.rows[0].id as string };
  }
  const ownerS = await session(owner.id);

  const browser = await chromium.launch();
  try {
    /* ============================================== append-only */
    console.log("\n[the audit log cannot be rewritten]");
    // Through the app's writer, which is what infers the patient.
    await audit(db as unknown as Parameters<typeof audit>[0], {
      clinicId: clinic.id,
      userId: owner.id,
      action: "qa.mark",
      entity: "patient_note",
      entityId: "n/a",
      detail: { patientId: patient },
    });
    check(
      "a superuser UPDATE is refused",
      await refused(db, `update audit_log set action = 'nothing' where clinic_id = $1`, [clinic.id])
    );
    check(
      "a superuser DELETE is refused while the clinic exists",
      await refused(db, `delete from audit_log where clinic_id = $1`, [clinic.id])
    );
    check(
      "nulling the user by hand is refused while that user exists",
      await refused(db, `update audit_log set user_id = null where clinic_id = $1`, [clinic.id])
    );
    const marked = (
      await db.query(`select patient_id from audit_log where clinic_id = $1 and action = 'qa.mark'`, [clinic.id])
    ).rows[0];
    check("a row about a patient names the patient", marked?.patient_id === patient);

    const gone = await mkUser("gone");
    await db.query(`insert into audit_log (clinic_id, user_id, action) values ($1, $2, 'qa.gone')`, [clinic.id, gone.id]);
    let deletedOk = true;
    try {
      await db.query(`delete from users where id = $1`, [gone.id]);
    } catch (e) {
      deletedOk = false;
      console.log("   ", (e as Error).message);
    }
    const goneRow = (
      await db.query(`select user_id from audit_log where clinic_id = $1 and action = 'qa.gone'`, [clinic.id])
    ).rows[0];
    check("deleting a user forgets them on their rows", deletedOk && goneRow && goneRow.user_id === null);

    const tmp = await mkClinic("tmp");
    await db.query(`insert into audit_log (clinic_id, action) values ($1, 'qa.tmp')`, [tmp.id]);
    let purged = true;
    try {
      await db.query(`delete from clinics where id = $1`, [tmp.id]);
    } catch (e) {
      purged = false;
      console.log("   ", (e as Error).message);
    }
    const left = (await db.query(`select count(*)::int as n from audit_log where clinic_id = $1`, [tmp.id])).rows[0].n;
    check("deleting a clinic takes its log with it", purged && left === 0);

    /* ============================================== where from */
    console.log("\n[a row records where it came from]");
    const res = await fetch(`${BASE}/api/c/${clinic.slug}/conversations/${conversation}`, {
      headers: {
        Cookie: `cos_session=${ownerS.token}`,
        "X-Forwarded-For": "203.0.113.66, 198.51.100.9",
        "User-Agent": `QA-Hardening/${tag}`,
      },
    });
    check("opening a conversation answers", res.status === 200, `status ${res.status}`);
    const conv = (
      await db.query(
        `select ip, user_agent, patient_id from audit_log
          where clinic_id = $1 and action = 'conversation.view' order by created_at desc limit 1`,
        [clinic.id]
      )
    ).rows[0];
    check("opening a conversation is a logged read", !!conv);
    check("the address is the proxy's, not the client's claim", conv?.ip === "198.51.100.9", String(conv?.ip));
    check("the browser is recorded", conv?.user_agent === `QA-Hardening/${tag}`);
    check("and so is the patient", conv?.patient_id === patient);

    console.log("\n[an x-ray label is a write, not a read]");
    const lab = await fetch(`${BASE}/api/c/${clinic.slug}/files/${file}/view`, {
      method: "PATCH",
      headers: { Cookie: `cos_session=${ownerS.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ view: "panoramic" }),
    });
    check("labelling answers", lab.status === 200, `status ${lab.status}`);
    const acts = (
      await db.query(`select action from audit_log where clinic_id = $1 and entity_id = $2`, [clinic.id, file])
    ).rows.map((r) => r.action as string);
    check("it is logged as patient.file.label", acts.includes("patient.file.label"), acts.join(","));
    check("and not as patient.file.view", !acts.includes("patient.file.view"));

    /* ============================================== sessions end */
    console.log("\n[taking someone's last way in ends their sessions]");
    const staffS = await session(staff.id);
    const twoS = await session(twoPlace.id);

    // A live stream, opened while they still belong here.
    const ctrl = new AbortController();
    const stream = await fetch(`${BASE}/api/c/${clinic.slug}/events`, {
      headers: { Cookie: `cos_session=${staffS.token}` },
      signal: ctrl.signal,
    });
    check("the live stream opens for a member", stream.status === 200);
    const ended = (async () => {
      const reader = stream.body!.getReader();
      const started = Date.now();
      try {
        while (true) {
          const { done } = await reader.read();
          if (done) return Date.now() - started;
        }
      } catch {
        return -1;
      }
    })();

    await db.query(`update clinic_members set active = false where id = any($1::uuid[])`, [[staffMember, twoHere]]);
    await revokeSessionsIfNoAccess(staff.id);
    await revokeSessionsIfNoAccess(twoPlace.id);
    const staffLeft = (await db.query(`select count(*)::int as n from sessions where user_id = $1`, [staff.id])).rows[0].n;
    check("a member with nowhere left to be is signed out everywhere", staffLeft === 0);
    const twoLeft = (await db.query(`select count(*)::int as n from sessions where id = $1`, [twoS.id])).rows[0].n;
    check("one who still works at another clinic keeps their session", twoLeft === 1);
    const after = await fetch(`${BASE}/api/me/notifications`, { headers: { Cookie: `cos_session=${staffS.token}` } });
    check("the old cookie no longer opens anything", after.status === 401, `status ${after.status}`);

    const closedIn = await Promise.race([ended, new Promise<number>((r) => setTimeout(() => r(-2), 80_000))]);
    ctrl.abort();
    check("the open stream closes itself within about a minute", closedIn > 0 && closedIn < 80_000, `${closedIn} ms`);

    /* ============================================== browser sign-in */
    console.log("\n[signing in and out, in a browser]");
    const ctx = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      extraHTTPHeaders: { "X-Forwarded-For": "192.0.2.44" },
    });
    await ctx.addCookies([{ name: "cos_locale", value: "en", url: BASE }]);
    const page = await ctx.newPage();
    await page.goto(`${BASE}/login`, { timeout: 120000 });
    await page.waitForLoadState("networkidle");

    // A wrong password first, for an account that exists.
    await page.fill('input[name="email"]', owner.email);
    await page.fill('input[name="password"]', "not-the-password");
    await page.click('button[type="submit"]');
    await page.waitForTimeout(2500);
    const failedRow = (
      await db.query(
        `select ip from audit_log where action = 'auth.login.failed' and user_id = $1 order by created_at desc limit 1`,
        [owner.id]
      )
    ).rows[0];
    check("a wrong password is in the log, against the account", !!failedRow);
    check("with the address it came from", failedRow?.ip === "192.0.2.44", String(failedRow?.ip));

    // A form action resets the fields it submitted, so both are typed again.
    await page.fill('input[name="email"]', owner.email);
    await page.fill('input[name="password"]', password);
    await page.click('button[type="submit"]');
    // "commit": the dashboard's live stream never lets "load" fire.
    await page.waitForURL((u) => !u.pathname.includes("login"), { timeout: 120000, waitUntil: "commit" });
    const sess = (
      await db.query(`select ip, user_agent from sessions where user_id = $1 order by created_at desc limit 1`, [owner.id])
    ).rows[0];
    check("the new session records its address", sess?.ip === "192.0.2.44", String(sess?.ip));
    check("and its browser", !!sess?.user_agent);
    const loginRow = (
      await db.query(
        `select ip from audit_log where action = 'auth.login' and user_id = $1 order by created_at desc limit 1`,
        [owner.id]
      )
    ).rows[0];
    check("the sign-in is logged with its address", loginRow?.ip === "192.0.2.44", String(loginRow?.ip));

    await page.goto(`${BASE}/c/${clinic.slug}`, { timeout: 120000, waitUntil: "commit" });
    await page.waitForSelector(`button[aria-label="Sign out"]`, { timeout: 120000, state: "attached" });
    // Unsent edits from this person, and some left behind by somebody else.
    await page.evaluate(
      `localStorage.setItem("autosave:qa-mine", JSON.stringify({ url: "/nowhere", patch: { x: 1 }, uid: ${JSON.stringify(owner.id)} }));
       localStorage.setItem("autosave:qa-theirs", JSON.stringify({ url: "/nowhere", patch: { y: 2 }, uid: "someone-else" }));`
    );
    await page.locator(`button[aria-label="Sign out"]:visible`).first().click();
    await page
      .waitForURL((u) => u.pathname.includes("login"), { timeout: 60000, waitUntil: "commit" })
      .catch(async () => {
        console.log("   still at", page.url());
        await page.screenshot({ path: "scripts/qa-shots/hardening-signout.png" });
      });
    check("signing out lands on the sign-in page", page.url().includes("/login"));
    await page.waitForTimeout(800);
    const leftover = (await page.evaluate(
      `Object.keys(localStorage).filter((k) => k.startsWith("autosave:")).length`
    )) as number;
    check("and leaves no unsaved edits in the browser", leftover === 0, `${leftover} left`);
    const outRow = (
      await db.query(`select 1 from audit_log where action = 'auth.logout' and user_id = $1`, [owner.id])
    ).rowCount;
    check("signing out is in the log", outRow === 1);
    await ctx.close();

    /* ============================================== the small things */
    console.log("\n[codes, the kiosk, and logs]");
    const sealed = sealOtp("482913");
    check("a stored code is not the code", !sealed.includes("482913") && sealed.startsWith("h1:"));
    check("the right code matches it", otpMatches(sealed, " 482913 "));
    check("a wrong one does not", !otpMatches(sealed, "482914"));
    check("a code stored before sealing still matches for its ten minutes", otpMatches("123456", "123456"));

    const key = `kiosk:qa-${tag}`;
    const fresh = await rateLimitPeek(key, 5, 15 * 60_000);
    for (let i = 0; i < 5; i++) await rateLimitShared(key, 5, 15 * 60_000);
    const stillOpen = await rateLimitPeek(key, 5, 15 * 60_000);
    check("a peek does not spend an attempt, and five failures shut it", fresh && !stillOpen);

    const masked = maskPhone("+962790001122");
    check("a phone in a log keeps its ends only", masked.startsWith("+9627") && masked.endsWith("122") && !masked.includes("90001"), masked);
  } finally {
    await browser.close();
    await db.query(`delete from clinics where id = any($1::uuid[])`, [[clinic.id, other.id]]);
    await db.query(`delete from users where email like $1`, [`qa-hard-%-${tag}@test.local`]);
    await db.end();
  }

  console.log(`\nqa-hardening: ${passed} passed, ${failures.length} failed`);
  for (const f of failures) console.log(`  - ${f}`);
  process.exit(failures.length ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
