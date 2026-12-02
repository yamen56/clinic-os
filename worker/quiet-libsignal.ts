/**
 * Keeps libsignal's session dumps out of the logs.
 *
 * libsignal (Baileys' Signal implementation) reports routine housekeeping by
 * printing the whole session record to the console: "Closing session:" followed
 * by the SessionEntry, private ratchet key and root key included. Production
 * logs carried dozens of these a day. They are key material that has no
 * business in a log, which is stored by a third party and read during
 * incidents, and at twenty-five lines each they buried the worker's own lines
 * about connections dropping and coming back, which were the ones needed to
 * diagnose those drops.
 *
 * Only the informational lines go. libsignal's errors ("Failed to decrypt
 * message with any known session", "Session error") go to console.error and are
 * left alone: those mean a patient's message could not be read.
 *
 * Imported once, at the top of worker/index.ts.
 */
const ROUTINE = [
  "Closing session",
  "Opening session",
  "Removing old closed session",
  "Session already closed",
  "Session already open",
  "Migrating session to",
  "Decrypted message with closed session",
  "Closing open session in favor of incoming prekey bundle",
  "Closing stale open session",
];

export function isRoutineLibsignal(first: unknown): boolean {
  return typeof first === "string" && ROUTINE.some((p) => first.startsWith(p));
}

for (const level of ["log", "info", "warn"] as const) {
  const original = console[level].bind(console);
  console[level] = (...args: unknown[]) => {
    if (isRoutineLibsignal(args[0])) return;
    original(...args);
  };
}

export {};
