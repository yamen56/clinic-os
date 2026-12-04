import {
  initAuthCreds,
  BufferJSON,
  proto,
  type AuthenticationState,
  type SignalDataTypeMap,
} from "@whiskeysockets/baileys";
import { withSystem } from "../db";
import { isSealed, openSecret, sealSecret } from "../../src/lib/crypto-secret";

/*
  The keys to a clinic's WhatsApp are sealed at rest (since 2026-12-04).

  What these rows hold:
  - They are the clinic's linked device: identity keys, Signal sessions and
    pre-keys.
  - A copy is enough to read the clinic's messages and send in its name, with
    no QR code, until the phone unlinks the device.
  - Until this change they sat in the database as plain JSON, and so in every
    nightly backup and every support copy.

  How a value is stored now:
  - Each value is one jsonb *string*, `enc:v1:...`, sealed with
    APP_ENCRYPTION_KEY (lib/crypto-secret).
  - A value without the `enc:v1:` prefix was written before this change. It
    reads exactly as it always did, so turning the key on needs no flag day.
  - Without the key nothing is sealed. Local development and QA run this way.

  The one hard failure is the one crypto-secret documents: a sealed row can't be
  opened once the key is gone, and that clinic has to link WhatsApp again. That
  is why the key has an offline copy (docs/security/encryption-and-keys.md).
*/

/** A value as Baileys hands it over, made ready for the jsonb column. */
function storedForm(value: unknown): string {
  const json = JSON.stringify(JSON.parse(JSON.stringify(value, BufferJSON.replacer)));
  const sealed = sealSecret(json);
  // Sealed: a jsonb string. Not sealed (no key): the object itself, as before.
  return sealed === json ? json : JSON.stringify(sealed);
}

/** A stored row back into what Baileys expects, whichever form it was written in. */
function readForm(stored: unknown): unknown {
  if (typeof stored === "string" && isSealed(stored)) {
    return JSON.parse(openSecret(stored), BufferJSON.reviver);
  }
  return JSON.parse(JSON.stringify(stored), BufferJSON.reviver);
}

/** Rows per statement when sealing what was written before the key was set. */
const SWEEP_BATCH = 200;

/**
 * Baileys auth state persisted per clinic in Postgres, so sessions survive
 * restarts without rescanning the QR.
 */
export async function useDbAuthState(clinicId: string): Promise<{
  state: AuthenticationState;
  saveCreds: () => Promise<void>;
  clear: () => Promise<void>;
  /** Resolves once every write asked for so far has reached the database. */
  flush: () => Promise<void>;
  /** Seals any row still stored plain, and says how many. Runs by itself 30s after the adapter opens. */
  sealStored: () => Promise<number>;
}> {
  /*
    Every write for this clinic goes through one queue, in the order Baileys
    made it.

    Each write takes its own pooled connection, so two writes issued a moment
    apart could commit in either order. For `creds` that means an older copy
    landing on top of a newer one: Baileys saves creds on most events, and the
    pre-key counters and routing info in it move forward every time. Nothing
    fails at the moment it happens. The stale copy is read back on the next
    restart, and the session starts out of step with the phone and with WhatsApp,
    which shows up as messages that cannot be decrypted, or a clinic asked to
    scan a QR code again for no visible reason.

    Reads wait for the queue too. A read issued after a write has to see that
    write, which a separate connection would not guarantee while it is still in
    flight.
  */
  let tail: Promise<void> = Promise.resolve();
  const enqueue = (work: () => Promise<void>): Promise<void> => {
    const run = tail.then(work, work);
    tail = run.catch(() => {});
    return run;
  };

  const read = async (key: string): Promise<unknown | null> => {
    const found = await readMany([key]);
    return found[key] ?? null;
  };

  /**
   * Many keys, one query.
   *
   * Baileys asks for keys in batches — every message decrypt fetches its
   * sender's session and identity together, and a resync asks for dozens at
   * once. Reading them one at a time meant one transaction per key: `begin`,
   * `set_config`, `select`, `commit`, four round trips, against a database on
   * the other side of the network. The batch is the same rows for a single
   * trip.
   */
  const readMany = async (keys: string[]): Promise<Record<string, unknown>> => {
    if (!keys.length) return {};
    await tail;
    return withSystem(async (c) => {
      const r = await c.query(
        `select key, value from whatsapp_auth_state where clinic_id = $1 and key = any($2::text[])`,
        [clinicId, keys]
      );
      const out: Record<string, unknown> = {};
      for (const row of r.rows) {
        out[row.key as string] = readForm(row.value);
      }
      return out;
    });
  };

  /**
   * A whole `keys.set` batch as one transaction.
   *
   * This is the one that mattered. Pairing uploads on the order of eight
   * hundred pre-keys in a single call, and writing them one transaction at a
   * time is eight hundred sequential round trips with the socket waiting on
   * every one of them. On a worker holding sixty clinics, a restart made all of
   * them do it at once.
   *
   * Same rows in and out — an upsert over unnested arrays, plus one delete for
   * the keys Baileys asked to forget. The primary key `(clinic_id, key)` is
   * what makes the conflict target valid.
   */
  const writeBatch = async (
    upserts: { key: string; value: unknown }[],
    removals: string[]
  ): Promise<void> => {
    if (!upserts.length && !removals.length) return;
    await enqueue(() => withSystem(async (c) => {
      if (upserts.length) {
        const ks = upserts.map((u) => u.key);
        const vs = upserts.map((u) => storedForm(u.value));
        await c.query(
          `insert into whatsapp_auth_state (clinic_id, key, value)
           select $1, k, v::jsonb from unnest($2::text[], $3::text[]) as t(k, v)
           on conflict (clinic_id, key)
             do update set value = excluded.value, updated_at = now()`,
          [clinicId, ks, vs]
        );
      }
      if (removals.length) {
        await c.query(
          `delete from whatsapp_auth_state where clinic_id = $1 and key = any($2::text[])`,
          [clinicId, removals]
        );
      }
    }));
  };

  const write = async (key: string, value: unknown): Promise<void> => {
    await writeBatch([{ key, value }], []);
  };

  const creds = ((await read("creds")) as ReturnType<typeof initAuthCreds>) ?? initAuthCreds();

  /*
    Seal what was written before the key was set.

    Why a sweep is needed:
    - Most rows would get sealed on their own, because Baileys rewrites creds
      and sessions as it works.
    - Pre-keys it never touches again would stay plain, and those are most of
      the table.

    What it does:
    - Shortly after a clinic's session starts, the plain rows left are sealed
      in place, a batch at a time.
    - It runs outside the write queue, on purpose. A first sweep can be
      thousands of rows, and Baileys' reads wait on that queue during the
      connection handshake. It doesn't need the queue's ordering, because of
      the conditional update below.
    - It reads the stored text (`value::text`) rather than the parsed value, so
      what gets sealed is exactly what was stored. A JavaScript number cannot
      round a large value on the way through.
    - A row is replaced only if it still holds the value that was read. A newer
      write by another connection to the same clinic is never put back to an
      older one; a row that changed is left for the next start.
  */
  const sweep = async (): Promise<number> => {
    if (!process.env.APP_ENCRYPTION_KEY) return 0;
    let sealed = 0;
    for (;;) {
      const { read: seen, updated } = await withSystem(async (c) => {
        const r = await c.query<{ key: string; json: string }>(
          /*
            "Not sealed" rather than "not a string". Baileys stores some
            values as plain JSON strings (the LID mappings), so being a string
            does not make a row sealed.
          */
          `select key, value::text as json from whatsapp_auth_state
            where clinic_id = $1
              and not (jsonb_typeof(value) = 'string' and left(value #>> '{}', 7) = 'enc:v1:')
            order by key limit $2`,
          [clinicId, SWEEP_BATCH]
        );
        if (!r.rows.length) return { read: 0, updated: 0 };
        const u = await c.query(
          `update whatsapp_auth_state s set value = to_jsonb(t.v), updated_at = now()
             from unnest($2::text[], $3::text[], $4::text[]) as t(k, o, v)
            where s.clinic_id = $1 and s.key = t.k and s.value = t.o::jsonb`,
          [
            clinicId,
            r.rows.map((x) => x.key),
            r.rows.map((x) => x.json),
            r.rows.map((x) => sealSecret(x.json)),
          ]
        );
        return { read: r.rows.length, updated: u.rowCount ?? 0 };
      });
      sealed += updated;
      // Done, or rows moved under us: stop rather than spin on the same ones.
      if (seen < SWEEP_BATCH || updated < seen) return sealed;
    }
  };
  if (process.env.APP_ENCRYPTION_KEY) {
    // After the handshake rather than during it; unref'd so it never holds a process open.
    const timer = setTimeout(() => {
      sweep()
        .then((n) => {
          if (n) console.log(`[wa ${clinicId.slice(0, 8)}] sealed ${n} stored keys`);
        })
        .catch((e) =>
          console.error(`[wa ${clinicId.slice(0, 8)}] sealing stored keys failed:`, (e as Error).message)
        );
    }, 30_000);
    timer.unref?.();
  }

  const state: AuthenticationState = {
    creds,
    keys: {
      get: async <T extends keyof SignalDataTypeMap>(type: T, ids: string[]) => {
        const out: { [id: string]: SignalDataTypeMap[T] } = {};
        const found = await readMany(ids.map((id) => `${type}:${id}`));
        for (const id of ids) {
          let value = (found[`${type}:${id}`] ?? null) as SignalDataTypeMap[T] | null;
          if (type === "app-state-sync-key" && value) {
            // The stored shape is a plain object either way; the union this key
            // now widens to no longer satisfies `fromObject`'s parameter, so
            // the cast says what was already true rather than changing it.
            value = proto.Message.AppStateSyncKeyData.fromObject(
              value as unknown as { [k: string]: unknown }
            ) as unknown as SignalDataTypeMap[T];
          }
          if (value) out[id] = value;
        }
        return out;
      },
      set: async (data) => {
        const upserts: { key: string; value: unknown }[] = [];
        const removals: string[] = [];
        for (const [type, byId] of Object.entries(data)) {
          for (const [id, value] of Object.entries(byId ?? {})) {
            const key = `${type}:${id}`;
            if (value) upserts.push({ key, value });
            else removals.push(key);
          }
        }
        await writeBatch(upserts, removals);
      },
    },
  };

  return {
    state,
    saveCreds: () => write("creds", creds),
    // Queued behind any write still in flight, so a late write cannot put keys back after it.
    clear: () =>
      enqueue(async () => {
        await withSystem((c) =>
          c.query(`delete from whatsapp_auth_state where clinic_id = $1`, [clinicId])
        );
      }),
    flush: () => tail,
    sealStored: sweep,
  };
}
