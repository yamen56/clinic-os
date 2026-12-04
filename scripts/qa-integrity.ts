/**
 * What a record said stays said, and a deleted file can come back
 * (migration 0134, Phase 7 of the HIPAA work).
 *
 *   npx tsx scripts/qa-integrity.ts
 *
 * - A note's versions and a visit record's versions cannot be rewritten or
 *   deleted, except as the app needs: a removed user or category forgotten,
 *   the record's own author still typing in the same sitting, and the history
 *   leaving with its note, record or clinic.
 * - Deleting a patient's file puts it in the bin with its bytes; an owner
 *   restores it from the Activity log; after 30 days the worker removes it
 *   for good, bytes first.
 *
 * Needs the local stack (`npm run dev:all`, warmed).
 */
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Client } from "pg";
import { createHash, randomBytes } from "node:crypto";
import { chromium } from "playwright";
import { hashPassword } from "../src/lib/auth";
import { purgeFileBin } from "../worker/file-bin";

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

async function main() {
  const db = new Client({ connectionString: PG });
  await db.connect();
  /** The SQLSTATE a statement fails with, or null when it succeeds. */
  const refused = async (sql: string, vals: unknown[] = [], asUser?: string): Promise<string | null> => {
    await db.query("begin");
    try {
      if (asUser !== undefined) await db.query(`select set_config('app.user_id', $1, true)`, [asUser]);
      await db.query(sql, vals);
      await db.query("commit");
      return null;
    } catch (e) {
      await db.query("rollback");
      return (e as { code?: string }).code ?? "error";
    }
  };

  const tag = Date.now().toString(36);
  const email = (who: string) => `qa-integ-${who}-${tag}@test.local`;
  const mkUser = async (who: string) =>
    (
      await db.query(
        `insert into users (email, password_hash, full_name, locale) values ($1, $2, $3, 'en') returning id`,
        [email(who), hashPassword(`Correct-Horse-${tag}`), `QA ${who}`]
      )
    ).rows[0].id as string;
  const owner = await mkUser("owner");
  const doc = await mkUser("doc");
  const other = await mkUser("other");
  const leaver = await mkUser("leaver");
  const slug = `qainteg${tag}`;
  const clinic = (
    await db.query(`insert into clinics (name, name_ar, slug, default_locale) values ($1, $1, $1, 'en') returning id`, [slug])
  ).rows[0].id as string;
  for (const [u, role, isOwner] of [
    [owner, "other", true],
    [doc, "doctor", false],
    [other, "doctor", false],
    [leaver, "doctor", false],
  ] as const) {
    await db.query(`insert into clinic_members (clinic_id, user_id, role, is_owner, permissions) values ($1, $2, $3, $4, '{"level":"full"}')`, [
      clinic,
      u,
      role,
      isOwner,
    ]);
  }
  const patient = (
    await db.query(`insert into patients (clinic_id, full_name, phone_e164, source) values ($1, 'Salma Nasser', '+962790771171', 'staff') returning id`, [
      clinic,
    ])
  ).rows[0].id as string;

  const storageDir = path.resolve("storage", clinic);
  try {
    /* ============================================================ notes */
    console.log("\n[a note's history cannot be rewritten]");
    const category = (
      await db.query(`insert into note_categories (clinic_id, name) values ($1, 'QA follow-ups') returning id`, [clinic])
    ).rows[0].id as string;
    const note = (
      await db.query(`insert into patient_notes (clinic_id, patient_id, author_id, category_id, body) values ($1, $2, $3, $4, 'Pain on biting, 36') returning id`, [
        clinic,
        patient,
        leaver,
        category,
      ])
    ).rows[0].id as string;
    const version = (
      await db.query(
        `insert into patient_note_versions (clinic_id, note_id, body, category_id, author_id) values ($1, $2, 'Pain on biting, 36', $3, $4) returning id`,
        [clinic, note, category, leaver]
      )
    ).rows[0].id as string;
    check(
      "changing what a version said is refused",
      (await refused(`update patient_note_versions set body = 'No pain' where id = $1`, [version])) === "23001"
    );
    check(
      "so is giving it another author",
      (await refused(`update patient_note_versions set author_id = $2 where id = $1`, [version, other])) === "23001"
    );
    check(
      "deleting a version while its note stands is refused",
      (await refused(`delete from patient_note_versions where id = $1`, [version])) === "23001"
    );
    check(
      "removing its category forgets the category",
      (await refused(`delete from note_categories where id = $1`, [category])) === null
    );
    check(
      "removing its author forgets the author",
      (await refused(`delete from users where id = $1`, [leaver])) === null
    );
    const v = (await db.query(`select body, author_id, category_id from patient_note_versions where id = $1`, [version])).rows[0];
    check("and the words are untouched", v?.body === "Pain on biting, 36" && v.author_id === null && v.category_id === null, JSON.stringify(v));

    /* ============================================================ visit records */
    console.log("\n[a visit record's history: only its author, in the same sitting]");
    const record = (
      await db.query(`insert into visit_records (clinic_id, patient_id, complaint, recorded_by) values ($1, $2, 'Swelling', $3) returning id`, [
        clinic,
        patient,
        doc,
      ])
    ).rows[0].id as string;
    const rv = (
      await db.query(
        `insert into visit_record_versions (clinic_id, record_id, complaint, author_id) values ($1, $2, 'Swelling', $3) returning id`,
        [clinic, record, doc]
      )
    ).rows[0].id as string;
    check(
      "the author, still typing, folds the edit in",
      (await refused(`update visit_record_versions set complaint = 'Swelling, lower left' where id = $1`, [rv], doc)) === null
    );
    check(
      "someone else may not",
      (await refused(`update visit_record_versions set complaint = 'Nothing' where id = $1`, [rv], other)) === "23001"
    );
    check(
      "nor a connection that names nobody",
      (await refused(`update visit_record_versions set complaint = 'Nothing' where id = $1`, [rv])) === "23001"
    );
    check(
      "nor change when it was written",
      (await refused(`update visit_record_versions set created_at = now() - interval '1 day' where id = $1`, [rv], doc)) === "23001"
    );
    // Eleven minutes on: written as if the sitting ended (triggers off for this one statement).
    await db.query("begin");
    await db.query("set local session_replication_role = replica");
    await db.query(`update visit_record_versions set updated_at = now() - interval '12 minutes' where id = $1`, [rv]);
    await db.query("commit");
    check(
      "after the sitting, the author may not either: the next save is a new version",
      (await refused(`update visit_record_versions set complaint = 'Changed later' where id = $1`, [rv], doc)) === "23001"
    );
    check(
      "deleting a version while its record stands is refused",
      (await refused(`delete from visit_record_versions where id = $1`, [rv])) === "23001"
    );
    const rvRow = (await db.query(`select complaint from visit_record_versions where id = $1`, [rv])).rows[0];
    check("what it said is what the sitting left", rvRow?.complaint === "Swelling, lower left", rvRow?.complaint);
    check(
      "removing the record takes its history with it",
      (await refused(`delete from visit_records where id = $1`, [record])) === null &&
        (await db.query(`select 1 from visit_record_versions where id = $1`, [rv])).rowCount === 0
    );

    /* ============================================================ file bin */
    console.log("\n[a deleted file waits 30 days, and an owner can put it back]");
    const rel = `${clinic}/qa/pano-${tag}.png`;
    const abs = path.resolve("storage", rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, Buffer.from("89504e470d0a1a0a0000", "hex"));
    const file = (
      await db.query(
        `insert into patient_files (clinic_id, patient_id, uploaded_by, kind, storage_path, file_name, mime_type, size_bytes, teeth)
         values ($1, $2, $3, 'xray', $4, 'pano.png', 'image/png', 10, '{36,37}') returning id`,
        [clinic, patient, doc, rel]
      )
    ).rows[0].id as string;

    const token = randomBytes(32).toString("hex");
    await db.query(
      `insert into sessions (token_hash, user_id, expires_at, last_seen_at, mfa_at) values ($1, $2, now() + interval '7 days', now(), now())`,
      [hashToken(token), owner]
    );
    const browser = await chromium.launch();
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    await ctx.addCookies([
      { name: "cos_session", value: token, url: BASE },
      { name: "cos_locale", value: "en", url: BASE },
    ]);
    const tab = await ctx.newPage();

    const deleteInBrowser = async () => {
      await tab.goto(`${BASE}/c/${slug}/patients/${patient}?tab=files`, { timeout: 120_000 });
      await tab.waitForSelector(`[data-file-tile="${file}"]`, { timeout: 60_000 });
      await tab.locator(`[data-file-tile="${file}"] button[aria-label="Delete"]`).click();
      await tab.getByRole("dialog").getByRole("button", { name: "Delete" }).click();
      return await until(async () => (await db.query(`select 1 from patient_files where id = $1`, [file])).rowCount === 0);
    };
    try {
      check("deleting it in the file takes it off the file", await deleteInBrowser());
      const bin = (await db.query(`select patient_id, file_name, paths, row->>'storage_path' as sp from patient_files_bin where file_id = $1`, [file])).rows[0];
      check("it is in the bin, whole", bin?.patient_id === patient && bin.file_name === "pano.png" && bin.sp === rel, JSON.stringify(bin));
      check("with every stored path it needs purging by", Array.isArray(bin?.paths) && bin.paths.includes(rel), JSON.stringify(bin?.paths));
      check("and its bytes are still in storage", existsSync(abs));
      const delRow = (
        await db.query(`select patient_id from audit_log where clinic_id = $1 and action = 'patient.file.delete' and entity_id = $2`, [clinic, file])
      ).rows[0];
      check("the delete is in the patient's trail", delRow?.patient_id === patient);

      await tab.goto(`${BASE}/c/${slug}/settings/activity?patient=${patient}`, { timeout: 120_000 });
      await tab.waitForSelector("[data-activity-log]", { timeout: 60_000 });
      const row = tab.locator(`[data-activity-row]`, { hasText: "Deleted a file" });
      check("the Activity log says so, with the file's name", (await row.count()) === 1 && (await row.innerText()).includes("pano.png"));
      const restore = tab.locator(`[data-file-restore="${file}"]`);
      check("and offers Restore", (await restore.count()) === 1);
      await restore.click();
      const back = await until(async () => (await db.query(`select 1 from patient_files where id = $1`, [file])).rowCount === 1);
      check("Restore puts it back", back);
      const f2 = (await db.query(`select storage_path, teeth, uploaded_by, patient_id from patient_files where id = $1`, [file])).rows[0];
      check(
        "as it was: same id, same bytes, its teeth and who uploaded it",
        f2?.storage_path === rel && JSON.stringify(f2.teeth) === JSON.stringify(["36", "37"]) && f2.uploaded_by === doc && f2.patient_id === patient,
        JSON.stringify(f2)
      );
      check("the bin is empty again", (await db.query(`select 1 from patient_files_bin where file_id = $1`, [file])).rowCount === 0);
      check(
        "the restore is logged",
        (await db.query(`select 1 from audit_log where clinic_id = $1 and action = 'patient.file.restore' and entity_id = $2`, [clinic, file])).rowCount === 1
      );
      const gone = await until(async () => (await tab.locator(`[data-file-restore="${file}"]`).count()) === 0, 30_000);
      check("and the button goes once it is back", gone);
      const text = await tab.locator("[data-activity-log]").innerText();
      check("the log reads Restored a deleted file", text.includes("Restored a deleted file"));

      console.log("\n[after 30 days it goes for good, bytes first]");
      check("deleted again", await deleteInBrowser());
      await db.query(`update patient_files_bin set deleted_at = now() - interval '29 days' where file_id = $1`, [file]);
      await purgeFileBin({ force: true });
      check("at 29 days it is kept", (await db.query(`select 1 from patient_files_bin where file_id = $1`, [file])).rowCount === 1 && existsSync(abs));
      await db.query(`update patient_files_bin set deleted_at = now() - interval '31 days' where file_id = $1`, [file]);
      await purgeFileBin({ force: true });
      check("at 31 days the row is gone", (await db.query(`select 1 from patient_files_bin where file_id = $1`, [file])).rowCount === 0);
      check("and so are the bytes", !existsSync(abs));
      const purge = (
        await db.query(`select patient_id, user_id from audit_log where clinic_id = $1 and action = 'patient.file.purge' and entity_id = $2`, [clinic, file])
      ).rows[0];
      check("the purge is logged against the patient, by nobody", purge?.patient_id === patient && purge.user_id === null, JSON.stringify(purge));
      await tab.goto(`${BASE}/c/${slug}/settings/activity?patient=${patient}`, { timeout: 120_000 });
      await tab.waitForSelector("[data-activity-log]", { timeout: 60_000 });
      check("no Restore once it is gone", (await tab.locator(`[data-file-restore]`).count()) === 0);
      check(
        "and the log says it was removed for good",
        (await tab.locator("[data-activity-log]").innerText()).includes("A deleted file was removed for good after 30 days")
      );
    } finally {
      await browser.close();
    }
  } finally {
    await db.query(`delete from clinics where id = $1`, [clinic]);
    await db.query(`delete from users where email like $1`, [`qa-integ-%-${tag}@test.local`]);
    await db.end();
    rmSync(storageDir, { recursive: true, force: true });
  }

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) {
    for (const f of failures) console.log(`  - ${f}`);
    process.exit(1);
  }
  process.exit(0);
}

async function until(fn: () => Promise<boolean>, ms = 30_000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn().catch(() => false)) return true;
    await new Promise((r) => setTimeout(r, 400));
  }
  return false;
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
