import {
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  type WAVersion,
} from "@whiskeysockets/baileys";

/**
 * Which WhatsApp Web version the worker says it is when it logs in.
 *
 * WhatsApp refuses a login from a web client it considers too old, with a 405
 * "Connection Failure". On 2026-12-01 it did exactly that from 00:09 to 12:07
 * UTC: every clinic on the platform was disconnected for twelve hours, and each
 * one retried every minute into the same 405 (about 2,000 refusals in all).
 *
 * The version came from `fetchLatestBaileysVersion`, which reads a constant out
 * of the Baileys repository on GitHub, so it changes only when the library's
 * maintainers commit a new one. They did around noon UTC, and the next retry
 * connected without anyone deploying anything. Until then the platform was
 * waiting on a stranger's commit.
 *
 * WhatsApp publishes its own current revision in web.whatsapp.com/sw.js, which
 * is what `fetchLatestWaWebVersion` reads. That is the version WhatsApp is
 * serving to browsers at this moment, so it is always accepted. Both sources are
 * asked, the newest answer wins, and a 405 asks again straight away instead of
 * waiting out the cache. Whatever a source returns, the version never goes
 * backwards: an answer older than one already used is ignored.
 */

/** Re-ask after this long; a 405 re-asks at once. */
const FRESH_MS = 30 * 60_000;
/** Per source. A login must not wait on a slow GitHub. */
const SOURCE_TIMEOUT_MS = 8_000;

export type VersionAnswer = { version: WAVersion; isLatest: boolean };
export type VersionSource = { name: string; fetch: () => Promise<VersionAnswer> };

/** True when `a` is a later version than `b`. */
export function isNewer(a: WAVersion, b: WAVersion): boolean {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return false;
}

function timeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      }
    );
  });
}

/**
 * The newest version any source vouches for, or the one already in use if
 * that is newer, or undefined when nothing answered and nothing is known (Baileys
 * then falls back to the version it was built with).
 *
 * A source that fails returns its bundled version with `isLatest: false`; those
 * are skipped, since the bundled number is exactly what goes stale.
 */
export async function resolveVersion(
  sources: VersionSource[],
  current: WAVersion | undefined
): Promise<{ version: WAVersion | undefined; source: string | null }> {
  const answers = await Promise.allSettled(sources.map((s) => timeout(s.fetch(), SOURCE_TIMEOUT_MS)));
  let best: WAVersion | undefined = current;
  let source: string | null = null;
  answers.forEach((a, i) => {
    if (a.status !== "fulfilled" || !a.value.isLatest) return;
    const v = a.value.version;
    if (!Array.isArray(v) || v.length !== 3 || v.some((n) => !Number.isFinite(n))) return;
    if (!best || isNewer(v, best)) {
      best = v;
      source = sources[i].name;
    }
  });
  return { version: best, source };
}

const SOURCES: VersionSource[] = [
  {
    name: "web.whatsapp.com",
    fetch: () => fetchLatestWaWebVersion({ signal: AbortSignal.timeout(SOURCE_TIMEOUT_MS) }),
  },
  { name: "Baileys on GitHub", fetch: () => fetchLatestBaileysVersion() },
];

let known: { version: WAVersion; at: number } | null = null;
let asking: Promise<WAVersion | undefined> | null = null;

/**
 * The version to log in with. Cached across every clinic in the process, and
 * concurrent callers share one lookup, so a worker reconnecting sixty clinics
 * after a deploy asks WhatsApp once, not sixty times.
 *
 * `fresh` is for a 405: WhatsApp has just said the version is too old, so the
 * cache is wrong and asking again is the whole point.
 */
export function waVersion(opts: { fresh?: boolean } = {}): Promise<WAVersion | undefined> {
  if (!opts.fresh && known && Date.now() - known.at < FRESH_MS) {
    return Promise.resolve(known.version);
  }
  asking ??= (async () => {
    const { version, source } = await resolveVersion(SOURCES, known?.version).catch(() => ({
      version: known?.version,
      source: null,
    }));
    if (version) {
      if (source) console.log(`[wa] logging in as WhatsApp Web ${version.join(".")} (from ${source})`);
      known = { version, at: Date.now() };
    }
    return version;
  })().finally(() => {
    asking = null;
  });
  return asking;
}
