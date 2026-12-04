/**
 * Does a clinic's WhatsApp stay up through everything that can drop it, and
 * stay down only when staying up would hurt the number?
 *
 * Written on 2026-12-02 after reading four days of production logs:
 *
 *   - WhatsApp closed every clinic's connection about fifty minutes into it,
 *     every connection, all day (a 500). Each one came back in five to seven
 *     seconds and flipped the session to "connecting" for those seconds, so
 *     anything gated on a connected session was refused in the gap.
 *   - On 12-01 WhatsApp refused the worker's client version (405) for twelve
 *     hours, for every clinic, until the Baileys maintainers committed a newer
 *     version number to GitHub.
 *   - A staff "Disconnect" was logged, stored and notified exactly as if the
 *     phone had unlinked the device.
 *
 * Four parts: the reconnect table (pure), the version choice (pure), a real
 * WASession driven through drops with a fake socket against the local
 * database, and the auth-state write queue.
 *
 *   npx tsx scripts/qa-wa-reconnect.ts
 */
import "../worker/env";
import { EventEmitter } from "node:events";
import { Client } from "pg";

// Short clocks, set before the session module reads them.
process.env.WA_QUIET_RECONNECT_MS = "1500";
process.env.WA_TELL_OWNER_AFTER_MS = "3000";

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

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(fn: () => Promise<boolean> | boolean, ms = 6000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await sleep(50);
  }
  return false;
}

/* ----------------------------------------------------------- a fake socket */

type Fake = {
  ev: EventEmitter;
  user?: { id: string; name?: string };
  ended: boolean;
  end: (err?: unknown) => void;
  logout: () => Promise<void>;
};

function factory() {
  const made: Fake[] = [];
  const make = () => {
    const ev = new EventEmitter();
    const s: Fake = {
      ev,
      ended: false,
      end(err) {
        if (s.ended) return;
        s.ended = true;
        ev.emit("connection.update", { connection: "close", lastDisconnect: { error: err, date: new Date() } });
      },
      async logout() {
        s.end({ output: { statusCode: 401 }, message: "Intentional Logout" });
      },
    };
    made.push(s);
    return s;
  };
  return { made, make };
}

const PHONE = "962700000001";
function open(s: Fake) {
  s.user = { id: `${PHONE}:7@s.whatsapp.net`, name: "QA" };
  s.ev.emit("connection.update", { connection: "open" });
}
/** Baileys reports a close as a Boom: the code on `output.statusCode`, the stanza on `data`. */
function drop(s: Fake, code: number, message = "Stream Errored (unknown)") {
  s.end({ output: { statusCode: code }, message, data: { tag: "stream:error", attrs: {} } });
}

async function main() {
  const { planClose, CODE } = await import("../worker/wa/reconnect");
  const { resolveVersion, isNewer, waVersion } = await import("../worker/wa/version");

  /* ======================================================= the reconnect table */
  console.log("\n[each kind of close gets its own answer]");
  const fixed = () => 0.5; // jitter at its midpoint, so delays are exact
  const plan = (code: number, failures = 0, linked = true, replacedRecently = 0) =>
    planClose({ code, failures, linked, replacedRecently, random: fixed });

  check("the phone unlinking is a logout, not a retry", plan(401).action === "logged_out");
  const ordinary = plan(500);
  check(
    "an ordinary drop comes back within about a second",
    ordinary.action === "reconnect" && ordinary.delayMs <= 1200 && ordinary.failure,
    ordinary.action === "reconnect" ? `${ordinary.delayMs}ms` : ordinary.action
  );
  for (const code of [428, 503, 408]) {
    const p = plan(code);
    check(`a ${code} is an ordinary drop too`, p.action === "reconnect" && p.delayMs <= 1200);
  }
  const third = plan(500, 3);
  check("repeated failures back off", third.action === "reconnect" && third.delayMs === 8000, `${(third as { delayMs: number }).delayMs}ms`);
  const many = plan(500, 30);
  check("never beyond a minute", many.action === "reconnect" && many.delayMs === 60_000);
  const restart = plan(CODE.restartRequired);
  check(
    "a requested restart is immediate and not a failure",
    restart.action === "reconnect" && restart.delayMs <= 500 && !restart.failure
  );
  const qr = plan(408, 0, false);
  check(
    "an unscanned QR code just shows a new one",
    qr.action === "reconnect" && !qr.failure && qr.delayMs <= 3000,
    qr.action === "reconnect" ? qr.why : ""
  );
  const refused = plan(405);
  check(
    "a refused version asks WhatsApp for the current one before retrying",
    refused.action === "reconnect" && refused.refreshVersion && refused.delayMs <= 1200
  );
  const replaced = plan(440, 0, true, 1);
  check(
    "another connection on the link is not fought over",
    replaced.action === "reconnect" && replaced.delayMs >= 60_000,
    replaced.action === "reconnect" ? `${replaced.delayMs / 1000}s` : ""
  );
  const replacedAgain = plan(440, 2, true, 3);
  check(
    "and each repeat waits longer",
    replacedAgain.action === "reconnect" && replacedAgain.delayMs >= 4 * 60_000,
    replacedAgain.action === "reconnect" ? `${replacedAgain.delayMs / 60_000} min` : ""
  );
  const capped = plan(440, 9, true, 12);
  check("up to half an hour", capped.action === "reconnect" && capped.delayMs === 30 * 60_000);
  const banned = plan(403);
  check(
    "a refused number is tried twice an hour, not every minute",
    banned.action === "reconnect" && banned.delayMs >= 24 * 60_000
  );
  const spread = new Set(
    Array.from({ length: 20 }, () => (planClose({ code: 500, failures: 2, linked: true, replacedRecently: 0 }) as { delayMs: number }).delayMs)
  );
  check("clinics that dropped together do not all return in the same instant", spread.size > 5, `${spread.size} distinct delays`);

  /* ============================================================ the version */
  console.log("\n[the version is whatever WhatsApp currently accepts]");
  const answer = (version: [number, number, number], isLatest = true) => async () => ({ version, isLatest });
  const v = await resolveVersion(
    [
      { name: "web", fetch: answer([2, 3000, 1056930458]) },
      { name: "github", fetch: answer([2, 3000, 1056491763]) },
    ],
    undefined
  );
  check("the newest answer wins", v.version?.[2] === 1056930458 && v.source === "web", `${v.version?.join(".")} from ${v.source}`);
  const stale = await resolveVersion(
    [
      { name: "web", fetch: answer([2, 3000, 1043857760], false) },
      { name: "github", fetch: answer([2, 3000, 1056491763]) },
    ],
    undefined
  );
  check(
    "a source's bundled fallback is never taken for the latest",
    stale.version?.[2] === 1056491763,
    stale.version?.join(".")
  );
  const down = await resolveVersion(
    [
      { name: "web", fetch: async () => { throw new Error("ENOTFOUND"); } },
      { name: "github", fetch: async () => { throw new Error("ECONNRESET"); } },
    ],
    [2, 3000, 1056491763]
  );
  check("with both sources down, the last good version stays", down.version?.[2] === 1056491763 && down.source === null);
  const backwards = await resolveVersion([{ name: "github", fetch: answer([2, 3000, 1043857760]) }], [2, 3000, 1056930458]);
  check("never goes backwards", backwards.version?.[2] === 1056930458);
  const nothing = await resolveVersion([{ name: "web", fetch: async () => { throw new Error("x"); } }], undefined);
  check("nothing known and nothing answered leaves it to Baileys", nothing.version === undefined);
  check("versions compare by part, not as text", isNewer([2, 3000, 1056930458], [2, 3000, 999999999]) && !isNewer([2, 2999, 9e9], [2, 3000, 1]));
  // Warms the cache the sessions below log in with; prints what WhatsApp says today.
  const live = await waVersion();
  console.log(`  info live version: ${live ? live.join(".") : "unavailable (offline?) — Baileys' bundled one would be used"}`);

  /* ================================================= a session, drop by drop */
  const { WASession } = await import("../worker/wa/session");
  const { useDbAuthState } = await import("../worker/wa/auth-state");
  const db = new Client({ connectionString: PG });
  await db.connect();
  const tag = Date.now().toString(36);
  const clinics: string[] = [];

  /** A clinic whose phone has linked this device: creds carry `me`. `desired` stays false so no dev worker picks it up. */
  async function clinic(label: string, linked = true): Promise<string> {
    const id = (
      await db.query(`insert into clinics (name, name_ar, slug) values ($1, $1, $2) returning id`, [
        `QA reconnect ${label}`,
        `qarc${label}${tag}`,
      ])
    ).rows[0].id as string;
    clinics.push(id);
    await db.query(
      `insert into whatsapp_sessions (clinic_id, desired, status) values ($1, false, 'disconnected')`,
      [id]
    );
    if (linked) {
      const seed = await useDbAuthState(id);
      seed.state.creds.me = { id: `${PHONE}:7@s.whatsapp.net`, name: "QA" };
      await seed.saveCreds();
    }
    return id;
  }
  const row = async (id: string) =>
    (await db.query(`select status, error, desired, qr, phone_number from whatsapp_sessions where clinic_id = $1`, [id])).rows[0];
  const told = async (id: string) =>
    (
      await db.query(`select body from notifications where clinic_id = $1 and kind = 'whatsapp_disconnected'`, [id])
    ).rows.map((r) => r.body as string);
  const keyRows = async (id: string) =>
    Number((await db.query(`select count(*) from whatsapp_auth_state where clinic_id = $1`, [id])).rows[0].count);

  const live2: InstanceType<typeof WASession>[] = [];
  const session = (id: string, make: () => unknown) => {
    const s = new WASession(id, make as never);
    live2.push(s);
    return s;
  };

  try {
    console.log("\n[an ordinary drop is invisible]");
    const a = await clinic("a");
    const fa = factory();
    const sa = session(a, fa.make);
    await sa.start();
    check("a socket was made", fa.made.length === 1);
    open(fa.made[0]);
    check("connected", await until(async () => (await row(a)).status === "connected"), (await row(a)).status);
    check("with its number", (await row(a)).phone_number === `+${PHONE}`);

    const t0 = Date.now();
    drop(fa.made[0], 500);
    check("the outbox stops handing it messages at once", !sa.connected);
    await sleep(300);
    check("but the clinic still reads as connected", (await row(a)).status === "connected", (await row(a)).status);
    check("a new socket follows within about a second", await until(() => fa.made.length === 2, 3000), `${Date.now() - t0}ms`);
    open(fa.made[1]);
    check("and is connected", await until(async () => sa.connected && (await row(a)).status === "connected"));
    check("nobody was told about a two-second gap", (await told(a)).length === 0);

    console.log("\n[an outage that lasts is shown, and the owner is told it is not theirs to fix]");
    drop(fa.made[1], 500);
    check("retry one", await until(() => fa.made.length === 3, 3000));
    drop(fa.made[2], 503, "Stream Errored (unknown)");
    check(
      "past the quiet window it reads as reconnecting",
      await until(async () => (await row(a)).status === "connecting", 4000),
      (await row(a)).status
    );
    const note = (await row(a)).error as string;
    check("with the attempt, the reason and the code", /attempt 2/.test(note) && /code 503/.test(note), note);
    check(
      "the owner hears about it once it outlasts the threshold",
      await until(async () => (await told(a)).length > 0, 5000),
      `${(await told(a)).length} notification(s)`
    );
    const body = (await told(a))[0] ?? "";
    check("in words that say nothing needs doing", body.includes("تلقائياً") && !body.includes("امسح"), body);
    check("a later retry comes after a longer wait", await until(() => fa.made.length === 4, 7000));
    open(fa.made[3]);
    check(
      "and once back it reads connected with no error",
      await until(async () => {
        const r = await row(a);
        return r.status === "connected" && r.error === null;
      })
    );

    console.log("\n[a 440 is not fought over]");
    drop(fa.made[3], 440, "Stream Errored (conflict)");
    await sleep(2500);
    check("no new socket within seconds", fa.made.length === 4, `${fa.made.length} sockets`);
    await sa.stop();
    check("stopping it writes disconnected", (await row(a)).status === "disconnected");

    console.log("\n[stopping cancels what was scheduled]");
    const b = await clinic("b");
    const fb = factory();
    const sb = session(b, fb.make);
    await sb.start();
    open(fb.made[0]);
    await until(async () => (await row(b)).status === "connected");
    drop(fb.made[0], 500);
    await sb.stop();
    await sleep(2000);
    check("no reconnect after a stop", fb.made.length === 1, `${fb.made.length} sockets`);
    check("and the stopped socket's own close did not overwrite the row", (await row(b)).status === "disconnected");

    console.log("\n[stopped while still starting]");
    const c = await clinic("c");
    const fc = factory();
    const sc = session(c, fc.make);
    const starting = sc.start();
    await sc.stop();
    await starting;
    await sleep(300);
    check("no orphan socket is opened behind the registry's back", fc.made.length === 0, `${fc.made.length} sockets`);

    console.log("\n[staff press Disconnect]");
    const d = await clinic("d");
    const fd = factory();
    const sd = session(d, fd.make);
    await sd.start();
    open(fd.made[0]);
    await until(async () => (await row(d)).status === "connected");
    await sd.stop({ logout: true });
    await sleep(500);
    const rd = await row(d);
    check("the device is unlinked and the clinic no longer wants a socket", rd.status === "disconnected" && rd.desired === false, `${rd.status}, desired ${rd.desired}`);
    check("it is not recorded as the phone logging out", rd.error !== "Logged out from the phone", String(rd.error));
    check("nobody is alerted about what they just did", (await told(d)).length === 0, `${(await told(d)).length}`);
    check("its keys are gone", (await keyRows(d)) === 0);

    console.log("\n[the phone unlinks the device]");
    const e = await clinic("e");
    const fe = factory();
    const se = session(e, fe.make);
    await se.start();
    open(fe.made[0]);
    await until(async () => (await row(e)).status === "connected");
    drop(fe.made[0], 401, "Stream Errored (conflict)");
    check("recorded as logged out", await until(async () => (await row(e)).status === "logged_out"));
    const re = await row(e);
    check("no longer wanted, so nothing retries it", re.desired === false);
    await sleep(1500);
    check("and nothing does", fe.made.length === 1);
    check("its keys are gone", (await keyRows(e)) === 0);
    const eb = (await told(e))[0] ?? "";
    check("the owner is asked to scan again", eb.includes("امسح"), eb);
    await se.stop();

    console.log("\n[a QR code nobody scanned]");
    const f = await clinic("f", false);
    const ff = factory();
    const sf = session(f, ff.make);
    await sf.start();
    ff.made[0].ev.emit("connection.update", { qr: "QR-ONE" });
    check("the code is shown", await until(async () => (await row(f)).qr === "QR-ONE"));
    drop(ff.made[0], 408, "QR refs attempts ended");
    check("the stale code is taken down", await until(async () => (await row(f)).qr === null));
    check("and a new one is on its way", await until(() => ff.made.length === 2, 5000));
    await sf.stop();
  } finally {
    for (const s of live2) await s.stop().catch(() => {});
    if (clinics.length) await db.query(`delete from clinics where id = any($1::uuid[])`, [clinics]);
  }

  /* ======================================================== the write queue */
  console.log("\n[creds are written in the order they were made]");
  const g = (
    await db.query(`insert into clinics (name, name_ar, slug) values ('QA order', 'ترتيب', $1) returning id`, [`qaord${tag}`])
  ).rows[0].id as string;
  try {
    const st = await useDbAuthState(g);
    const creds = st.state.creds as unknown as { qaCounter?: number };
    const saves: Promise<void>[] = [];
    for (let i = 1; i <= 60; i++) {
      creds.qaCounter = i;
      saves.push(st.saveCreds());
    }
    await Promise.all(saves);
    /*
      Opened before reading, so this holds with APP_ENCRYPTION_KEY set too.
      A sealed row is one jsonb string (worker/wa/auth-state.ts), and
      `value->>'qaCounter'` on that reads null.
    */
    const { openSecret } = await import("../src/lib/crypto-secret");
    const raw = (await db.query(`select value from whatsapp_auth_state where clinic_id = $1 and key = 'creds'`, [g])).rows[0]?.value;
    const stored = (typeof raw === "string" ? JSON.parse(openSecret(raw)) : raw) as { qaCounter?: number } | undefined;
    const back = { n: stored?.qaCounter === undefined ? undefined : String(stored.qaCounter) };
    check("the last save is what is stored", back?.n === "60", `stored ${back?.n}`);

    void st.state.keys.set({ "app-state-sync-version": { qa: { version: 7, hash: Buffer.alloc(0), indexValueMap: {} } } } as never);
    const read = await st.state.keys.get("app-state-sync-version", ["qa"]);
    check("a read sees a write issued just before it", (read.qa as { version?: number } | undefined)?.version === 7);

    void st.state.keys.set({ "app-state-sync-version": { late: { version: 1, hash: Buffer.alloc(0), indexValueMap: {} } } } as never);
    await st.clear();
    check("a clear lands after the writes queued before it", (await keyRows(g)) === 0, `${await keyRows(g)} rows left`);
    await st.flush();
  } finally {
    await db.query(`delete from clinics where id = $1`, [g]);
  }

  console.log("\n[session dumps stay out of the logs; decrypt failures do not]");
  const { isRoutineLibsignal } = await import("../worker/quiet-libsignal");
  check("libsignal's session dump is dropped", isRoutineLibsignal("Closing session:"));
  check("so is its migration chatter", isRoutineLibsignal("Closing open session in favor of incoming prekey bundle"));
  check("a failed decrypt is not", !isRoutineLibsignal("Failed to decrypt message with any known session..."));
  check("nor is the worker's own line", !isRoutineLibsignal("[wa x] closed (code 500)"));

  await db.end();
  const { pool } = await import("../worker/db");
  await pool.end().catch(() => {});

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) {
    for (const f of failures) console.log(`  - ${f}`);
    process.exit(1);
  }
  process.exit(0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
