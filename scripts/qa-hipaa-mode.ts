/**
 * What HIPAA mode withholds, and whom it tells (Phase 5 of the HIPAA work).
 *
 *   npx tsx scripts/qa-hipaa-mode.ts
 *
 * Two clinics side by side, one in HIPAA mode and one not, so every check has
 * its control: the same push, message, file, link or event in the ordinary
 * clinic must come out exactly as before.
 *
 * Needs the local stack (`npm run dev:all`, warmed), including the worker for
 * the invoice PDF render.
 */
import { readFileSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import path from "node:path";
import { Client, type PoolClient } from "pg";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { chromium, devices, type Browser, type BrowserContext } from "playwright";

// The server signs visit links and print keys with this; the script must agree (never loadEnvConfig).
if (!process.env.INTERNAL_API_SECRET) {
  const line = readFileSync(".env", "utf8")
    .split(/\r?\n/)
    .find((l) => l.startsWith("INTERNAL_API_SECRET="));
  const v = line?.slice("INTERNAL_API_SECRET=".length).trim().replace(/^["']|["']$/g, "");
  if (v) process.env.INTERNAL_API_SECRET = v;
}

import { hashPassword } from "../src/lib/auth";
import { privatePush, type Pending } from "../worker/notifications";
import { bulkReadWatch, BULK_READ_LIMIT } from "../worker/bulk-reads";
import { systemMessage } from "../src/lib/system-messages";
import { renderMessage } from "../src/lib/automation/variables";
import { visitToken } from "../src/lib/visit-link";
import { invoicePrintUrl } from "../src/lib/invoice-link";
import { en } from "../src/lib/i18n/en";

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

async function until(fn: () => Promise<boolean>, ms = 30_000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn().catch(() => false)) return true;
    await new Promise((r) => setTimeout(r, 400));
  }
  return false;
}

async function main() {
  const db = new Client({ connectionString: PG });
  await db.connect();
  const tag = Date.now().toString(36);
  const email = (who: string) => `qa-hipaa-${who}-${tag}@test.local`;
  const password = `Correct-Horse-${tag}`;

  const mkUser = async (who: string, admin = false) =>
    (
      await db.query(
        `insert into users (email, password_hash, full_name, locale, is_super_admin, admin_permissions)
         values ($1, $2, $3, 'en', $4, case when $4 then '{"level":"full"}'::jsonb else '{}'::jsonb end) returning id`,
        [email(who), hashPassword(password), `QA ${who}`, admin]
      )
    ).rows[0].id as string;
  const owner = await mkUser("owner");
  const owner2 = await mkUser("owner2");
  const staff = await mkUser("staff");
  const doc = await mkUser("doc");
  const outsider = await mkUser("outsider");
  const admin = await mkUser("admin", true);

  const mkClinic = async (slug: string, hipaa: boolean) =>
    (
      await db.query(
        `insert into clinics (name, name_ar, slug, hipaa_mode, hipaa_mode_at, default_locale)
         values ($1, $1, $1, $2, case when $2 then now() end, 'en') returning id`,
        [slug, hipaa]
      )
    ).rows[0].id as string;
  const hSlug = `qahiph${tag}`;
  const nSlug = `qahipn${tag}`;
  const H = await mkClinic(hSlug, true);
  const N = await mkClinic(nSlug, false);

  const member = async (clinic: string, user: string, role: string, perms: object, isOwner = false) =>
    (
      await db.query(
        `insert into clinic_members (clinic_id, user_id, role, is_owner, permissions) values ($1, $2, $3, $4, $5) returning id`,
        [clinic, user, role, isOwner, JSON.stringify(perms)]
      )
    ).rows[0].id as string;
  const docMember: Record<string, string> = {};
  for (const c of [H, N]) {
    await member(c, owner, "other", { level: "full" }, true);
    await member(c, owner2, "other", { level: "full" }, true);
    await member(c, staff, "receptionist", { level: "custom", caps: { patients: true, calendar: true } });
    docMember[c] = await member(c, doc, "doctor", { level: "full" });
  }
  await member(N, outsider, "receptionist", { level: "custom", caps: { patients: true } });

  const patientIn = async (clinic: string, name: string) =>
    (
      await db.query(`insert into patients (clinic_id, full_name, phone_e164, source) values ($1, $2, '+962790771199', 'staff') returning id`, [
        clinic,
        name,
      ])
    ).rows[0].id as string;
  const serviceIn = async (clinic: string) =>
    (await db.query(`insert into services (clinic_id, name, duration_min, price) values ($1, 'Root canal', 30, 20) returning id`, [clinic])).rows[0]
      .id as string;
  const pH = await patientIn(H, "Nada Haddad");
  const pN = await patientIn(N, "Nada Haddad");
  const sH = await serviceIn(H);
  const sN = await serviceIn(N);

  async function makeSession(userId: string, opts: { reauth?: boolean } = {}) {
    const token = randomBytes(32).toString("hex");
    await db.query(
      `insert into sessions (token_hash, user_id, expires_at, last_seen_at, mfa_at, reauth_at)
       values ($1, $2, now() + interval '7 days', now(), now(), case when $3 then now() end)`,
      [hashToken(token), userId, !!opts.reauth]
    );
    return token;
  }
  const get = (token: string | null, p: string) =>
    fetch(`${BASE}${p}`, { headers: token ? { Cookie: `cos_session=${token}` } : {}, redirect: "manual" });
  async function contextFor(browser: Browser, token: string, phone = false): Promise<BrowserContext> {
    const ctx = await browser.newContext(phone ? { ...devices["iPhone 13"] } : { viewport: { width: 1280, height: 900 } });
    await ctx.addCookies([
      { name: "cos_session", value: token, url: BASE },
      { name: "cos_locale", value: "en", url: BASE },
    ]);
    return ctx;
  }
  const alerts = async (userId: string, clinicId: string) =>
    (
      await db.query<{ title: string; body: string }>(
        `select title, body from notifications where user_id = $1 and clinic_id = $2 and kind = 'security_alert' order by created_at`,
        [userId, clinicId]
      )
    ).rows;

  const storageDirs: string[] = [];
  const browser = await chromium.launch();
  try {
    /* ============================================================ push */
    console.log("\n[a phone's lock screen is told only that something came]");
    const pending = (over: Partial<Pending>): Pending => ({
      id: randomUUID(),
      user_id: owner,
      clinic_id: H,
      kind: "team_message",
      title: "Dr Rana: Nada Haddad",
      body: "Her X-ray shows a cyst on 36",
      url: `/c/${hSlug}/conversations/team?t=x`,
      read_at: null,
      push_after: null,
      dedupe_key: null,
      phone_e164: null,
      notification_prefs: null,
      locale: "en",
      tz: "Asia/Amman",
      slug: hSlug,
      clinic_name: hSlug,
      clinic_count: 1,
      hipaa_mode: true,
      ...over,
    });
    const hidden = privatePush(pending({}));
    check("a HIPAA clinic's message is pushed with a generic title", hidden?.title === "New notification", JSON.stringify(hidden));
    check("and no patient, and no message text", !!hidden && !JSON.stringify(hidden).includes("Nada") && !JSON.stringify(hidden).includes("cyst"));
    check("in the person's own language", privatePush(pending({ locale: "ar" }))?.title === "إشعار جديد");
    check(
      "naming the clinic when they work at several",
      privatePush(pending({ clinic_count: 2 }))?.title === `${hSlug} · New notification`
    );
    check("a security alert keeps its words", privatePush(pending({ kind: "security_alert" })) === null);
    check("the ordinary clinic's push is unchanged", privatePush(pending({ hipaa_mode: false, clinic_id: N })) === null);

    /* ============================================================ WhatsApp */
    console.log("\n[a patient's WhatsApp says when, not what]");
    const c = db as unknown as PoolClient;
    const rxVars = {
      "patient.first_name": "Nada",
      "patient.name": "Nada Haddad",
      "clinic.name": "QA",
      "doctor.name": "Dr Rana",
      "prescription.date": "4 December",
      "prescription.medicines": "Amoxicillin 500 mg — three times a day",
      "prescription.diagnosis": "Tonsillitis",
    };
    const rxH = await systemMessage(c, { clinicId: H, key: "prescription_sent", lang: "en", vars: rxVars });
    const rxN = await systemMessage(c, { clinicId: N, key: "prescription_sent", lang: "en", vars: rxVars });
    check("the prescription message leaves out the medicines", !rxH.body.includes("Amoxicillin"), rxH.body.replace(/\n/g, " | "));
    check("but still says it is a prescription, with the date", rxH.body.includes("prescription") && rxH.body.includes("4 December"));
    check("with one paragraph break where the list was, not two", !/\n\s*\n\s*\n/.test(rxH.body));
    check("the ordinary clinic's lists them as before", rxN.body.includes("Amoxicillin"));
    const bookVars = {
      "patient.first_name": "Nada",
      "clinic.name": "QA",
      "appointment.service": "Root canal",
      "appointment.doctor": "Dr Rana",
      "appointment.when": "Sunday 6 December, 4:30 PM",
    };
    const bookH = await systemMessage(c, { clinicId: H, key: "booking_confirmed", lang: "en", vars: bookVars });
    const bookN = await systemMessage(c, { clinicId: N, key: "booking_confirmed", lang: "en", vars: bookVars });
    check("the booking confirmation leaves out the service", !bookH.body.includes("Root canal") && bookH.body.includes("Sunday 6 December"));
    check("and leaves no empty line where it was", !/\n\n🗓/.test(bookH.body) && bookH.body.includes("confirmed:\nDr Rana"), bookH.body.replace(/\n/g, " | "));
    check("the ordinary clinic's names it", bookN.body.includes("Root canal"));

    const flow = "Hi {{patient.first_name}}, your tooth ({{treatment.tooth}}) still needs a crown.\n🦷 {{treatment.name}}\nReply 1 to book.";
    const ctx = { patient: { first_name: "Nada" }, treatment: { name: "Root canal", tooth: "36", session_label: "Session 2 of 3" } };
    const flowH = renderMessage(flow, ctx, true);
    check(
      "an automation's message drops the treatment and the tooth, and reads cleanly",
      flowH === "Hi Nada, your tooth still needs a crown.\nReply 1 to book.",
      flowH.replace(/\n/g, " | ")
    );
    check("the same message elsewhere keeps them", renderMessage(flow, ctx).includes("(36)") && renderMessage(flow, ctx).includes("🦷 Root canal"));

    /* ============================================================ caching */
    console.log("\n[a patient's file leaves no copy in the browser]");
    const fileIn = async (clinic: string, patient: string) => {
      const rel = `${clinic}/qa/pano-${tag}.png`;
      const abs = path.resolve("storage", rel);
      mkdirSync(path.dirname(abs), { recursive: true });
      storageDirs.push(path.resolve("storage", clinic));
      writeFileSync(abs, Buffer.from("89504e470d0a1a0a0000", "hex"));
      return (
        await db.query(
          `insert into patient_files (clinic_id, patient_id, kind, storage_path, file_name, mime_type, size_bytes)
           values ($1, $2, 'xray', $3, 'pano.png', 'image/png', 10) returning id`,
          [clinic, patient, rel]
        )
      ).rows[0].id as string;
    };
    const fH = await fileIn(H, pH);
    const fN = await fileIn(N, pN);
    const ownerTok = await makeSession(owner, { reauth: true });
    const fileH = await get(ownerTok, `/api/c/${hSlug}/files/${fH}`);
    const fileN = await get(ownerTok, `/api/c/${nSlug}/files/${fN}`);
    check("the HIPAA clinic's file is sent no-store", fileH.status === 200 && fileH.headers.get("cache-control") === "private, no-store", `${fileH.status} ${fileH.headers.get("cache-control")}`);
    check("the ordinary clinic's is cached as before", fileN.status === 200 && fileN.headers.get("cache-control") === "private, max-age=3600", `${fileN.status} ${fileN.headers.get("cache-control")}`);

    /* ============================================================ links */
    console.log("\n[patient links run out in HIPAA mode]");
    const visitAt = async (clinic: string, patient: string, service: string, daysAgo: number) => {
      const id = (
        await db.query(
          `insert into appointments (clinic_id, patient_id, doctor_member_id, service_id, starts_at, ends_at, status)
           values ($1, $2, $3, $4, now() - make_interval(days => $5), now() - make_interval(days => $5) + interval '30 minutes', 'completed') returning id`,
          [clinic, patient, docMember[clinic], service, daysAgo]
        )
      ).rows[0].id as string;
      return `/v/${visitToken(id, patient)}`;
    };
    const oldH = await (await get(null, await visitAt(H, pH, sH, 31))).text();
    const newH = await (await get(null, await visitAt(H, pH, sH, 10))).text();
    const oldN = await (await get(null, await visitAt(N, pN, sN, 31))).text();
    check("a visit link a month after the visit says it has expired", oldH.includes('data-visit-missing="expired"'));
    check("one ten days after still opens", !newH.includes("data-visit-missing"));
    check("the ordinary clinic's old link still opens", !oldN.includes("data-visit-missing"));

    const invoiceIn = async (clinic: string, patient: string, n: number, paid: boolean, daysAgo: number) =>
      (
        await db.query<{ id: string; public_token: string; receipt_token: string; number: string }>(
          `insert into invoices (clinic_id, patient_id, seq, number, status, currency, subtotal, total, amount_paid, created_at, issue_date,
                                 receipt_token, receipt_issued_at)
           values ($1, $2, $3, $4, $5, 'JOD', 50, 50, $6, now() - make_interval(days => $7), current_date - $7::int,
                   case when $8 then encode(gen_random_bytes(16), 'hex') end, case when $8 then now() - make_interval(days => $7) end)
           returning id, public_token, receipt_token, number`,
          [clinic, patient, n, `QA-${tag}-${n}`, paid ? "paid" : "sent", paid ? 50 : 0, daysAgo, paid]
        )
      ).rows[0];
    const paidOldH = await invoiceIn(H, pH, 1, true, 100);
    const owedOldH = await invoiceIn(H, pH, 2, false, 100);
    const paidNewH = await invoiceIn(H, pH, 3, true, 20);
    const paidOldN = await invoiceIn(N, pN, 1, true, 100);
    const page = async (p: string) => (await get(null, p)).text();
    check("a settled invoice's link 100 days on has expired", (await page(`/inv/${paidOldH.public_token}`)).includes("data-link-expired"));
    check("one still owed keeps working", !(await page(`/inv/${owedOldH.public_token}`)).includes("data-link-expired"));
    check("one settled 20 days ago keeps working", !(await page(`/inv/${paidNewH.public_token}`)).includes("data-link-expired"));
    check("the ordinary clinic's old invoice keeps working", !(await page(`/inv/${paidOldN.public_token}`)).includes("data-link-expired"));
    check("its receipt link has expired too", (await page(`/rcp/${paidOldH.receipt_token}`)).includes("data-link-expired"));
    const printed = await page(invoicePrintUrl("", "inv", paidOldH.public_token));
    check("the clinic's print render still opens the expired invoice", !printed.includes("data-link-expired") && printed.includes(paidOldH.number));
    const forged = await page(`/inv/${paidOldH.public_token}?print=1&exp=${Date.now() + 60_000}&sig=forged`);
    check("a made-up print key does not", forged.includes("data-link-expired"));
    const pdf = await get(ownerTok, `/api/c/${hSlug}/invoices/${paidOldH.id}/pdf`);
    const pdfBytes = Buffer.from(await pdf.arrayBuffer());
    check(
      "and the invoice PDF still renders from it",
      pdf.status === 200 && pdfBytes.subarray(0, 4).toString() === "%PDF",
      `${pdf.status} ${pdf.headers.get("content-type")}`
    );

    /* ============================================================ passwords */
    console.log("\n[new passwords are 12 characters at a HIPAA clinic]");
    const resetFor = async (userId: string) => {
      const raw = randomBytes(24).toString("hex");
      await db.query(
        `insert into auth_tokens (user_id, purpose, token_hash, expires_at) values ($1, 'reset', $2, now() + interval '1 hour')`,
        [userId, hashToken(raw)]
      );
      return `/reset/${raw}`;
    };
    const anon = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    await anon.addCookies([{ name: "cos_locale", value: "en", url: BASE }]);
    const rp = await anon.newPage();
    await rp.goto(`${BASE}${await resetFor(staff)}`, { timeout: 120_000 });
    await rp.waitForSelector('input[name="password"]', { timeout: 60_000 });
    const hint = await rp.locator("form").innerText();
    check("the reset form asks for 12", hint.includes(en.auth.passwordHint12));
    check("and the field says so", (await rp.locator('input[name="password"]').getAttribute("minlength")) === "12");
    // Past the browser's own check, to prove the server's.
    await rp.evaluate(`document.querySelectorAll('input[type="password"]').forEach((i) => i.removeAttribute("minlength"))`);
    await rp.fill('input[name="password"]', "Eleven-char");
    await rp.fill('input[name="confirm"]', "Eleven-char");
    await rp.click('button[type="submit"]');
    check(
      "eleven characters are refused by the server",
      await until(async () => (await rp.locator("form").innerText()).includes(en.auth.errors.tooShort12), 60_000)
    );
    const rp2 = await anon.newPage();
    await rp2.goto(`${BASE}${await resetFor(outsider)}`, { timeout: 120_000 });
    await rp2.waitForSelector('input[name="password"]', { timeout: 60_000 });
    check("someone at an ordinary clinic is asked for 8", (await rp2.locator("form").innerText()).includes(en.auth.passwordHint));
    await anon.close();

    /* ============================================================ AI and dictation */
    console.log("\n[the AI receptionist and dictation are off]");
    const oc = await contextFor(browser, ownerTok);
    const op = await oc.newPage();
    await op.goto(`${BASE}/c/${hSlug}/ai`, { timeout: 120_000 });
    check("the AI page says why it stays off", await until(async () => (await op.locator("[data-ai-hipaa]").count()) === 1, 60_000));
    check("and the switch cannot be turned on", await op.locator('[role="switch"]').first().isDisabled());
    await op.goto(`${BASE}/c/${nSlug}/ai`, { timeout: 120_000 });
    await op.waitForLoadState("networkidle");
    check("the ordinary clinic's AI page has no such note", (await op.locator("[data-ai-hipaa]").count()) === 0);
    await oc.close();

    const inRoom = async (clinic: string, patient: string, service: string) =>
      db.query(
        `insert into appointments (clinic_id, patient_id, doctor_member_id, service_id, starts_at, ends_at, status, arrived_at, seated_at)
         values ($1, $2, $3, $4, now() - interval '20 minutes', now() + interval '10 minutes', 'confirmed', now() - interval '20 minutes', now() - interval '18 minutes')`,
        [clinic, patient, docMember[clinic], service]
      );
    await inRoom(H, pH, sH);
    await inRoom(N, pN, sN);
    const dc = await contextFor(browser, await makeSession(doc), true);
    const dp = await dc.newPage();
    const talkIn = async (slug: string, patient: string) => {
      await dp.goto(`${BASE}/c/${slug}/patients/${patient}`, { timeout: 120_000 });
      await dp.waitForSelector("[data-visit-record-open]", { timeout: 90_000 });
      await dp.click("[data-visit-record-open]");
      await dp.waitForSelector("[data-record-sheet]", { timeout: 30_000 });
      await dp.waitForTimeout(800);
      return dp.locator("[data-record-talk]").count();
    };
    const speech = (await dp.evaluate(`typeof (window.SpeechRecognition || window.webkitSpeechRecognition) === "function"`)) as boolean;
    const talkH = await talkIn(hSlug, pH);
    const talkN = await talkIn(nSlug, pN);
    check("the visit record offers no dictation", talkH === 0);
    check(`the ordinary clinic's offers it where the browser can (${speech ? "it can" : "it cannot"})`, talkN === (speech ? 1 : 0));
    await dc.close();

    /* ============================================================ alerts */
    console.log("\n[owners are told]");
    // A full export.
    const ex = await get(ownerTok, `/api/c/${hSlug}/patients/export-all?format=csv`);
    check("the owner exports every patient", ex.status === 200, String(ex.status));
    const exAlert = (await alerts(owner2, H)).find((a) => a.title.includes("exported the whole patient list"));
    check("the other owner is told, with the count", !!exAlert && exAlert.body.startsWith("1 patient."), JSON.stringify(exAlert));
    check("the one who did it is not", !(await alerts(owner, H)).some((a) => a.title.includes("exported")));
    await get(ownerTok, `/api/c/${nSlug}/patients/export-all?format=csv`);
    check("an ordinary clinic's export tells nobody", (await alerts(owner2, N)).length === 0);

    // Clinicti support opening the workspace.
    const visitBy = async (slug: string) => {
      const ac = await contextFor(browser, await makeSession(admin));
      const ap = await ac.newPage();
      await ap.goto(`${BASE}/admin/clinics/${slug}`, { timeout: 120_000 });
      await ap.getByRole("button", { name: en.admin.openWorkspace }).click({ timeout: 60_000 });
      await ap.fill('input[name="reason"]', "Checking the reminders for the owner");
      await ap.locator('form button[type="submit"]').last().click();
      await ap.waitForURL((u) => u.pathname.startsWith(`/c/${slug}`), { timeout: 90_000 }).catch(() => {});
      await ac.close();
    };
    await visitBy(hSlug);
    const supAlert = (await alerts(owner, H)).find((a) => a.title.includes("support opened the workspace"));
    check("a support visit tells the owners, with the reason", !!supAlert && supAlert.body.includes("Checking the reminders"), JSON.stringify(supAlert));
    await visitBy(nSlug);
    check("an ordinary clinic's support visit tells nobody new", !(await alerts(owner, N)).some((a) => a.title.includes("support")));

    // An account locked by wrong passwords.
    await db.query(`delete from auth_attempts where scope = 'login' and (key like 'ip:%' or key = $1)`, [`email:${email("staff")}`]);
    await db.query(
      `insert into auth_attempts (scope, key) select 'login', $1 from generate_series(1, 14)`,
      [`email:${email("staff")}`]
    );
    const lc = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    await lc.addCookies([{ name: "cos_locale", value: "en", url: BASE }]);
    const lp = await lc.newPage();
    await lp.goto(`${BASE}/login`, { timeout: 120_000 });
    await lp.waitForLoadState("networkidle");
    await lp.fill('input[name="email"]', email("staff"));
    await lp.fill('input[name="password"]', "not-the-password");
    await lp.click('button[type="submit"]');
    check(
      "the fifteenth wrong password locks the account and tells the owners",
      await until(async () => (await alerts(owner, H)).some((a) => a.title.includes("locked after wrong passwords")), 60_000)
    );
    check("an ordinary clinic's owners are not told", !(await alerts(owner, N)).some((a) => a.title.includes("locked")));
    await lc.close();
    await db.query(`delete from auth_attempts where key = $1 or key like 'ip:%'`, [`email:${email("staff")}`]);

    // One person opening a great many files.
    const reads = async (clinic: string, userId: string, n: number) =>
      db.query(
        `insert into audit_log (clinic_id, user_id, action, entity, entity_id, patient_id)
         select $1, $2, 'patient.view', 'patient', g::text, gen_random_uuid() from generate_series(1, $3) g`,
        [clinic, userId, n]
      );
    await reads(H, doc, BULK_READ_LIMIT + 1);
    await reads(H, staff, BULK_READ_LIMIT);
    await reads(N, doc, BULK_READ_LIMIT + 1);
    await bulkReadWatch({ force: true });
    await bulkReadWatch({ force: true });
    const bulk = (await alerts(owner, H)).filter((a) => a.title.includes("patient files in an hour"));
    check(`more than ${BULK_READ_LIMIT} files in an hour tells the owners, once`, bulk.length === 1 && bulk[0].title.includes("QA doc"), JSON.stringify(bulk));
    check(`exactly ${BULK_READ_LIMIT} does not`, !bulk.some((a) => a.title.includes("QA staff")));
    check("an ordinary clinic's owners are not told", !(await alerts(owner, N)).some((a) => a.title.includes("patient files")));
  } finally {
    await browser.close();
    await db.query(`delete from clinics where id = any($1::uuid[])`, [[H, N]]);
    await db.query(`delete from users where email like $1`, [`qa-hipaa-%-${tag}@test.local`]);
    for (const d of storageDirs) rmSync(d, { recursive: true, force: true });
    await db.end();
  }

  console.log(`\nqa-hipaa-mode: ${passed} passed, ${failures.length} failed`);
  for (const f of failures) console.log(`  - ${f}`);
  process.exit(failures.length ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
