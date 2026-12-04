import { Client } from "pg";
import { createGzip, gunzipSync } from "node:zlib";
import { pipeline } from "node:stream/promises";
import { Readable, Transform, Writable } from "node:stream";
import { createRequire } from "node:module";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { saveSystemStream, listSystemFiles, listSystemFileDetails, openFile, deleteFile } from "./storage";

/**
 * Logical backups of the whole database.
 *
 * The database moved onto a volume we own, which means recovery is now ours to
 * arrange. Railway snapshots the volume, but that protects against the disk
 * failing — not against the far likelier accident: a bad migration, a mistaken
 * delete, a bug that quietly corrupts a column. Those replicate into a snapshot
 * as faithfully as anything else.
 *
 * So this is a *logical* backup — the rows themselves, in Postgres' own COPY
 * text format. Two properties matter and neither is available from a volume
 * snapshot:
 *
 *   portable — it restores into any Postgres anywhere. A managed service, a
 *     laptop. Nothing about it is tied to the host it came from, which is what
 *     stops a hosting problem from becoming a data problem.
 *   inspectable — it is text. When something has gone wrong you can read it,
 *     grep it, and restore one table rather than the world.
 *
 * COPY rather than INSERT statements for the reason the migrator uses it too:
 * jsonb, arrays, numerics and Arabic cross unchanged, with no marshalling
 * through JavaScript types to get them subtly wrong.
 */

const require_ = createRequire(import.meta.url);

type CopyStreams = {
  from: (sql: string) => Writable;
  to: (sql: string) => Readable;
};

/**
 * A production dependency, and it has to stay one.
 *
 * This used to say "a backup runs in the worker, which installs dev deps" and
 * `pg-copy-streams` sat in devDependencies on that basis. `Dockerfile.worker`
 * runs `npm ci --omit=dev`, so the require below threw on every tick from the
 * day the feature shipped, the scheduler logged it and moved on, and the
 * database went unbacked-up for five weeks without a single alarm. The comment
 * was the bug: it described an arrangement nobody had checked.
 */
function copyStreams(): CopyStreams {
  try {
    return require_("pg-copy-streams") as CopyStreams;
  } catch {
    throw new Error(
      "backups need pg-copy-streams as a *production* dependency — the worker image installs with --omit=dev"
    );
  }
}

/**
 * Whether this process could take a backup if asked, right now.
 *
 * Reported by the worker's /health so the answer is a measured fact rather than
 * an inference from package.json. The failure it exists to catch is precisely
 * the one that hid for five weeks: the module is present on every developer's
 * machine and absent from the image that actually runs the job, and nothing
 * finds that out until the small hours when a backup is attempted and lost.
 */
export function backupEngineReady(): boolean {
  try {
    copyStreams();
    return true;
  } catch {
    return false;
  }
}

/** Marks the start of a table's data inside the archive. */
const TABLE_MARKER = "-- @table ";

/*
  Archives are sealed at rest (since 2026-12-04).

  Why:
  - Each archive is every patient record in every clinic. Until this change it
    was readable by anyone who could list the bucket: a leaked storage key, a
    share set up by mistake, a support copy.
  - With BACKUP_ENCRYPTION_KEY set, the gzip stream is sealed with AES-256-GCM
    on its way to storage and named `*.sql.gz.enc`.

  The layout of a sealed file:
    "COSBK1\n" · key id (8 bytes) · IV (12 bytes) · ciphertext · tag (16 bytes)
  - The header is authenticated as well (GCM's additional data), so the key id
    and IV cannot be swapped without the tag failing.
  - The key id is a hash of the key, never the key. It lets an archive say which
    key it needs, which is what makes rotation workable: the current key and
    `_PREVIOUS` are both tried by id, not by trial decryption.

  What it does not do:
  - It never skips a backup for want of a key. Unset, archives are written plain
    as they always were. /admin/monitoring marks them, and an ops notice stays
    up while the newest is plain.
  - A restore holds the whole archive in memory, as it already did. So the tag
    is checked before a single row is touched: a damaged or altered archive is
    refused outright, never half-restored.
*/
const SEALED_MAGIC = Buffer.from("COSBK1\n", "latin1");
const KEY_ID_BYTES = 8;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const HEADER_BYTES = SEALED_MAGIC.length + KEY_ID_BYTES + IV_BYTES;
const SEALED_SUFFIX = ".enc";

type ArchiveKey = { id: Buffer; key: Buffer };

function archiveKey(raw: string | undefined): ArchiveKey | null {
  if (!raw) return null;
  // Hashed rather than decoded, like crypto-secret: any long random string is a valid key.
  const key = createHash("sha256").update(raw, "utf8").digest();
  const id = createHash("sha256")
    .update("clinicos-backup-key-id\0")
    .update(key)
    .digest()
    .subarray(0, KEY_ID_BYTES);
  return { id, key };
}

/** The key new archives are sealed with, or null to write them plain. */
function sealingKey(): ArchiveKey | null {
  return archiveKey(process.env.BACKUP_ENCRYPTION_KEY);
}

/** Every key an archive may have been sealed with, newest first. */
function openingKeys(): ArchiveKey[] {
  return [process.env.BACKUP_ENCRYPTION_KEY, process.env.BACKUP_ENCRYPTION_KEY_PREVIOUS]
    .map(archiveKey)
    .filter((k): k is ArchiveKey => k !== null);
}

/** Whether an archive's name says it is sealed. */
export function isSealedArchiveName(name: string): boolean {
  return name.endsWith(SEALED_SUFFIX);
}

/** Seals a stream: the header first, the ciphertext as it comes, the tag last. */
function sealingStream(k: ArchiveKey): Transform {
  const iv = randomBytes(IV_BYTES);
  const header = Buffer.concat([SEALED_MAGIC, k.id, iv]);
  const cipher = createCipheriv("aes-256-gcm", k.key, iv);
  cipher.setAAD(header);
  let headerSent = false;
  const withHeader = (b: Buffer) => {
    if (headerSent) return b;
    headerSent = true;
    return Buffer.concat([header, b]);
  };
  return new Transform({
    transform(chunk: Buffer, _enc, cb) {
      try {
        cb(null, withHeader(cipher.update(chunk)));
      } catch (e) {
        cb(e as Error);
      }
    },
    flush(cb) {
      try {
        cb(null, withHeader(Buffer.concat([cipher.final(), cipher.getAuthTag()])));
      } catch (e) {
        cb(e as Error);
      }
    },
  });
}

/**
 * An archive as read from storage, back to the gzip bytes inside it.
 *
 * - A plain archive, from before encryption or without a key, passes through
 *   unchanged.
 * - Throws, with what to do about it, when the key is missing or the archive
 *   has been altered.
 */
export function openArchive(archive: Buffer): Buffer {
  if (!archive.subarray(0, SEALED_MAGIC.length).equals(SEALED_MAGIC)) return archive;
  if (archive.length < HEADER_BYTES + TAG_BYTES) {
    throw new Error("this archive is truncated: it is shorter than its own header. Nothing was restored.");
  }
  const header = archive.subarray(0, HEADER_BYTES);
  const id = header.subarray(SEALED_MAGIC.length, SEALED_MAGIC.length + KEY_ID_BYTES);
  const iv = header.subarray(SEALED_MAGIC.length + KEY_ID_BYTES);
  const k = openingKeys().find((x) => x.id.equals(id));
  if (!k) {
    throw new Error(
      `this archive is encrypted with a key that is not set here (key id ${id.toString("hex")}). ` +
        "Set BACKUP_ENCRYPTION_KEY, or BACKUP_ENCRYPTION_KEY_PREVIOUS, to the key the worker had " +
        "when it was taken. Nothing was restored."
    );
  }
  const decipher = createDecipheriv("aes-256-gcm", k.key, iv);
  decipher.setAAD(header);
  decipher.setAuthTag(archive.subarray(archive.length - TAG_BYTES));
  try {
    return Buffer.concat([
      decipher.update(archive.subarray(HEADER_BYTES, archive.length - TAG_BYTES)),
      decipher.final(),
    ]);
  } catch {
    throw new Error(
      "this archive failed its integrity check: it was altered, damaged or cut short after it " +
        "was written. Nothing was restored."
    );
  }
}

function connect(url: string): Client {
  const local = /@(localhost|127\.0\.0\.1|\[::1\])[:/]/.test(url);
  return new Client({
    connectionString: url,
    ssl: process.env.PGSSL === "disable" || local ? undefined : { rejectUnauthorized: false },
    connectionTimeoutMillis: 20000,
    statement_timeout: 0,
  } as never);
}

async function tablesOf(c: Client): Promise<string[]> {
  const r = await c.query<{ name: string }>(
    `select c.relname as name
       from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind = 'r'
      order by c.relname`
  );
  return r.rows.map((x) => x.name);
}

export type BackupResult = {
  path: string;
  bytes: number;
  tables: number;
  rows: number;
  /** Sealed with BACKUP_ENCRYPTION_KEY. */
  encrypted: boolean;
};

/**
 * Dumps every table and stores the archive.
 *
 * `_migrations` is included deliberately: restoring into an empty database
 * needs to know which schema version these rows belong to, and finding that out
 * afterwards is guesswork.
 */
export async function backupDatabase(
  opts: { url?: string; keep?: number; keepMonthly?: number } = {}
): Promise<BackupResult> {
  const url = opts.url ?? process.env.DATABASE_SUPER_URL ?? process.env.DATABASE_URL;
  if (!url) throw new Error("no database URL for backup");
  const copy = copyStreams();

  const c = connect(url);
  await c.connect();

  const counts = { rows: 0, tables: 0 };

  /*
    The archive as a generator rather than as a buffer.

    Every byte used to be kept in `chunks` and then copied again by
    `Buffer.concat`, so a backup needed roughly twice the compressed archive
    resident at once — fine at today's 0.1 MB and fatal at a few hundred
    clinics, where the job that protects the data would be the job that runs the
    worker out of heap. Yielding lets `pipeline` apply backpressure: the dump
    goes out to storage as fast as storage accepts it and no faster, and nothing
    but the part in flight is ever held.
  */
  async function* archive(tables: string[]): AsyncGenerator<string | Buffer> {
    yield `-- clinic-os logical backup\n-- created ${new Date().toISOString()}\n-- tables ${tables.length}\n`;
    for (const t of tables) {
      /*
        An exact count, not an estimate from the planner: `restoreDatabase`
        skips a section it is told holds zero rows, so a table under-counted to
        0 would restore as empty and nothing would say so.
      */
      const n = Number(
        (await c.query<{ n: string }>(`select count(*)::text as n from "${t}"`)).rows[0].n
      );
      counts.rows += n;
      yield `${TABLE_MARKER}${t} ${n}\n`;
      if (n === 0) continue;
      // node-pg's types do not describe the COPY submittable; see copy-database.ts.
      const submit = c.query.bind(c) as unknown as (s: unknown) => Readable;
      const reader = submit(copy.to(`copy "${t}" to stdout`));
      for await (const chunk of reader) yield chunk as Buffer;
      // COPY's own end-of-data marker, so a restore can stream straight into it.
      yield "\\.\n";
    }
  }

  const tables = await tablesOf(c);
  counts.tables = tables.length;

  /*
    Refuse to write a backup that contains nothing.

    The URL above prefers DATABASE_SUPER_URL and falls back to DATABASE_URL,
    and that fallback is the hazard: the app role is subject to row-level
    security, and this code sets no RLS context, so every tenant-scoped table
    would answer `select count(*)` with 0. The archive would be well-formed,
    the upload would succeed, the log would read "56 tables, 0 rows", and the
    only thing standing between this clinic and losing its patients would be a
    file full of headers.

    A live database is never legitimately empty, so there is no reading of zero
    that is worth writing to storage. Failing here is loud, reaches the alerting
    in lib/ops-alert, and — unlike the silent version — is true.
  */
  const visible = Number(
    (
      await c.query<{ n: string }>(
        `select coalesce(sum(n), 0)::text as n from (
           select (select count(*) from clinics) as n
           union all select (select count(*) from users)
         ) s`
      )
    ).rows[0].n
  );
  if (visible === 0) {
    throw new Error(
      "backup aborted: this connection can see no clinics and no users. " +
        "That is what row-level security looks like from the app role — check " +
        "DATABASE_SUPER_URL is set for the worker, rather than trusting the fallback."
    );
  }

  const gzip = createGzip({ level: 9 });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  // Sealed after compression: ciphertext does not compress, and gzip first is what keeps the archive small.
  const key = sealingKey();
  const sealer = key ? sealingStream(key) : null;
  const name = `clinicos-${stamp}.sql.gz${sealer ? SEALED_SUFFIX : ""}`;

  /*
    Both halves started together: the uploader reads the compressed side while
    the generator fills the other. Awaiting them in sequence would deadlock —
    gzip's buffer fills, the generator blocks, and nothing is ever read.
  */
  const uploading = saveSystemStream("backups", name, sealer ?? gzip);
  // Kept from going unhandled if the pipeline below fails first.
  uploading.catch(() => {});
  let saved: { storagePath: string; sizeBytes: number };
  try {
    if (sealer) await pipeline(Readable.from(archive(tables)), gzip, sealer);
    else await pipeline(Readable.from(archive(tables)), gzip);
    saved = await uploading;
  } finally {
    await c.end().catch(() => {});
  }

  await prune(opts.keep ?? 14, opts.keepMonthly ?? 12);

  return {
    path: saved.storagePath,
    bytes: saved.sizeBytes,
    tables: counts.tables,
    rows: counts.rows,
    encrypted: !!sealer,
  };
}

/**
 * Retention, in two tiers.
 *
 * A fortnight of nightly archives answers "somebody deleted the wrong thing on
 * Tuesday". It does not answer the slower question — a column quietly corrupted
 * by a bug that shipped in March and noticed in June — because by then every
 * archive that predates the damage has been pruned. So the first archive of
 * each month is also kept, for a year by default: twelve extra files, and the
 * difference between a recoverable mistake and a permanent one.
 */
async function prune(keepDaily: number, keepMonthly: number): Promise<void> {
  if (keepDaily <= 0) return;
  // Names are ISO-stamped, so lexical order is chronological.
  const all = await listSystemFiles("backups");
  const keep = new Set(all.slice(-keepDaily));

  const firstOfMonth = new Map<string, string>();
  for (const key of all) {
    const m = /clinicos-(\d{4}-\d{2})-/.exec(key);
    if (m && !firstOfMonth.has(m[1])) firstOfMonth.set(m[1], key);
  }
  for (const key of [...firstOfMonth.values()].slice(-keepMonthly)) keep.add(key);

  for (const key of all) if (!keep.has(key)) await deleteFile(key).catch(() => {});
}

/**
 * The moment an archive was taken, read out of its own name.
 *
 * The name rather than the object's upload time, because the name is when the
 * dump *began* — which is the answer to "how far back can we go", and the
 * upload time is merely when it finished arriving.
 */
export function backupTakenAt(key: string): Date | null {
  const m = /clinicos-(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})/.exec(key);
  if (!m) return null;
  const [, y, mo, d, h, mi, s] = m;
  return new Date(Date.UTC(+y, +mo - 1, +d, +h, +mi, +s));
}

export type BackupEntry = {
  /** Full storage key, which is what `readBackup` takes. */
  key: string;
  /** Just the file name, for showing to a person. */
  name: string;
  takenAt: Date | null;
  bytes: number;
  /** Sealed with a backup key; read from the name, so no download is needed to know. */
  encrypted: boolean;
};

/** Every archive, oldest first, with its size — for the admin listing. */
export async function listBackupDetails(): Promise<BackupEntry[]> {
  const files = await listSystemFileDetails("backups");
  return files.map((f) => ({
    key: f.key,
    name: f.key.split("/").pop() ?? f.key,
    takenAt: backupTakenAt(f.key),
    bytes: f.size,
    encrypted: isSealedArchiveName(f.key),
  }));
}

/*
  Proof that somebody restored an archive, kept beside the archives.

  `npm run backup:verify` restores the newest archive into a scratch database on
  a laptop. Until 2026-12-04 nothing remembered that it had run, so "when did
  anyone last check the backups restore?" had no answer short of asking.

  A clean run now writes one small JSON file here:
  - The time is in the name, so the newest record can be dated from a listing
    alone, without a download.
  - It goes to storage rather than the production database. The drill touches
    production nowhere else, and should not start writing to it just to
    leave a note.
  - The last 24 are kept: two years of monthly drills.
*/
const CHECKS_FOLDER = "backup-checks";
const CHECKS_KEPT = 24;

/** Records a clean test-restore. Called by scripts/restore.ts --verify, and only after one. */
export async function recordBackupVerified(r: {
  archive: string;
  rows: number;
  tables: number;
}): Promise<void> {
  const at = new Date();
  const stamp = at.toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const body = Buffer.from(JSON.stringify({ verifiedAt: at.toISOString(), ...r }), "utf8");
  await saveSystemStream(CHECKS_FOLDER, `verified-${stamp}.json`, Readable.from([body]));
  const all = await listSystemFiles(CHECKS_FOLDER);
  for (const key of all.slice(0, -CHECKS_KEPT)) await deleteFile(key).catch(() => {});
}

/** When an archive was last restored cleanly, or null if that has never been recorded. */
export async function lastBackupVerifiedAt(): Promise<Date | null> {
  const all = await listSystemFiles(CHECKS_FOLDER);
  const last = all[all.length - 1];
  const m = last && /verified-(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})/.exec(last);
  if (!m) return null;
  const [, y, mo, d, h, mi, s] = m;
  return new Date(Date.UTC(+y, +mo - 1, +d, +h, +mi, +s));
}

/** When the newest archive was taken, or null if there are none at all. */
export async function newestBackupAt(): Promise<Date | null> {
  const all = await listSystemFiles("backups");
  const last = all[all.length - 1];
  return last ? backupTakenAt(last) : null;
}

/** Hours since the last archive; Infinity when there has never been one. */
export async function backupAgeHours(): Promise<number> {
  const at = await newestBackupAt();
  return at ? (Date.now() - at.getTime()) / 3_600_000 : Infinity;
}

/**
 * Restores an archive into a database whose schema already exists.
 *
 * Deliberately not "restore into anything": the schema comes from the
 * migrations, so a restored database is built the same way production was
 * rather than inheriting whatever the archive happened to carry.
 */
export async function restoreDatabase(archive: Buffer, url: string): Promise<{ tables: number; rows: number }> {
  const copy = copyStreams();
  // Opened and unpacked before connecting: a wrong key or an altered archive must fail with the target untouched.
  const text = gunzipSync(openArchive(archive)).toString("utf8");
  const c = connect(url);
  await c.connect();

  // Foreign keys are checked by triggers; the archive is in alphabetical order,
  // not dependency order. Re-validated below rather than trusted.
  await c.query("set session_replication_role = replica");

  const lines = text.split("\n");
  let i = 0;
  let tables = 0;
  let rows = 0;

  // Empty first, or a restore into a live database doubles everything.
  const present = await tablesOf(c);
  if (present.length) {
    await c.query(`truncate table ${present.map((t) => `"${t}"`).join(", ")} cascade`);
  }

  while (i < lines.length) {
    const line = lines[i++];
    if (!line.startsWith(TABLE_MARKER)) continue;
    const [name, countText] = line.slice(TABLE_MARKER.length).split(" ");
    const expected = Number(countText);
    tables++;
    if (expected === 0) continue;

    const body: string[] = [];
    while (i < lines.length && lines[i] !== "\\.") body.push(lines[i++]);
    i++; // step past the terminator

    const submit = c.query.bind(c) as unknown as (s: unknown) => Writable;
    const writer = submit(copy.from(`copy "${name}" from stdin`));
    await pipeline(Readable.from([body.join("\n") + "\n"]), writer);
    rows += expected;
  }

  await c.query("set session_replication_role = origin");

  const fks = await c.query<{ tbl: string; con: string }>(
    `select c.relname as tbl, con.conname as con
       from pg_constraint con
       join pg_class c on c.oid = con.conrelid
       join pg_namespace n on n.oid = c.relnamespace
      where con.contype = 'f' and n.nspname = 'public'`
  );
  for (const f of fks.rows) {
    await c.query(`alter table "${f.tbl}" validate constraint "${f.con}"`);
  }

  await c.end();
  return { tables, rows };
}

/** Fetches an archive back out of storage. */
export async function readBackup(storagePath: string): Promise<Buffer | null> {
  const f = await openFile(storagePath);
  return f?.data ?? null;
}

export async function listBackups(): Promise<string[]> {
  return listSystemFiles("backups");
}
