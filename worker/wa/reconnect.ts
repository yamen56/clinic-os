/**
 * What to do when a clinic's WhatsApp socket closes.
 *
 * The old rule was one rule for everything: wait five seconds times the number
 * of tries, up to a minute, and go again. That was too slow for the drops that
 * matter least and too fast for the ones that matter most.
 *
 * - **Too slow for the ordinary drop.** WhatsApp closes healthy connections by
 *   itself: production logs show a 500 about fifty minutes into a connection,
 *   every connection, all day, plus the odd 428 or 503. These need nothing but
 *   a new connection, and every second spent waiting is a second the clinic's
 *   messages sit in the queue.
 * - **Too fast for the drops that are about the number.** A 440 means another
 *   connection is using this clinic's link, and answering at once kicks it off,
 *   which kicks this one off, five seconds apart for as long as both run. A 403
 *   means WhatsApp has refused the number itself. An unofficial client that keeps
 *   reappearing in either situation is the behaviour that gets a number
 *   restricted, and a ban cannot be appealed.
 *
 * Kept free of sockets and timers so the whole table can be tested directly
 * (scripts/qa-wa-reconnect.ts).
 */

/** Baileys' DisconnectReason values, plus the 405 it has no name for. */
export const CODE = {
  restartRequired: 515,
  loggedOut: 401,
  forbidden: 403,
  /** WhatsApp refused the client version. See ./version. */
  versionRefused: 405,
  timedOut: 408,
  multideviceMismatch: 411,
  connectionClosed: 428,
  connectionReplaced: 440,
  badSession: 500,
  unavailableService: 503,
} as const;

export type CloseInput = {
  code: number;
  /** Failed attempts since the socket was last open. */
  failures: number;
  /** True once the clinic's phone has linked this device; false while showing a QR code. */
  linked: boolean;
  /** 440s from this clinic in the last half hour, this one included. */
  replacedRecently: number;
  /** For tests. */
  random?: () => number;
};

export type ClosePlan =
  | { action: "logged_out"; why: string }
  | {
      action: "reconnect";
      delayMs: number;
      /** Whether this counts as a failed attempt (a 515 or a QR timing out does not). */
      failure: boolean;
      /** Ask WhatsApp for its current version before trying again. */
      refreshVersion: boolean;
      /** Plain words for the log and the settings page. */
      why: string;
    };

const SECOND = 1000;
const MINUTE = 60 * SECOND;

/** ±20%, so clinics that dropped together do not all come back in the same instant. */
function jitter(ms: number, random: () => number): number {
  return Math.round(ms * (0.8 + random() * 0.4));
}

/**
 * Ordinary drops: back within a second the first time, then doubling to a
 * minute. A connection that cannot get back in a minute is failing for a reason
 * that retrying faster will not fix.
 */
function backoff(failures: number, random: () => number): number {
  if (failures <= 0) return jitter(SECOND, random);
  return jitter(Math.min(2 ** failures * SECOND, MINUTE), random);
}

export function planClose(input: CloseInput): ClosePlan {
  const random = input.random ?? Math.random;
  const { code, failures, linked } = input;

  if (code === CODE.loggedOut) {
    return { action: "logged_out", why: "the phone unlinked this device" };
  }

  // Part of linking, and sometimes asked for by the server: reconnect now.
  if (code === CODE.restartRequired) {
    return { action: "reconnect", delayMs: 250, failure: false, refreshVersion: false, why: "restart requested by WhatsApp" };
  }

  // Showing a QR code nobody scanned. Show a fresh one; nothing has failed.
  if (!linked && (code === CODE.timedOut || code === 0)) {
    return { action: "reconnect", delayMs: 3 * SECOND, failure: false, refreshVersion: false, why: "QR code expired" };
  }

  if (code === CODE.versionRefused) {
    return {
      action: "reconnect",
      delayMs: backoff(failures, random),
      failure: true,
      refreshVersion: true,
      why: "WhatsApp refused the client version",
    };
  }

  /*
    Someone else is using this link. With the lease (wa/leases.ts) that should
    only ever be a moment of overlap between two workers, which settles within a
    reconcile tick. Wait well past that before taking it back, and wait longer
    each time it happens again, so two connections never trade places on a loop.
  */
  if (code === CODE.connectionReplaced) {
    const n = Math.max(1, input.replacedRecently);
    return {
      action: "reconnect",
      delayMs: jitter(Math.min(MINUTE * 2 ** (n - 1), 30 * MINUTE), random),
      failure: true,
      refreshVersion: false,
      why: "another connection took over this WhatsApp link",
    };
  }

  /*
    WhatsApp has refused the number. Trying every minute cannot change that and
    looks like exactly what it is. Try twice an hour, so a temporary block that
    lifts is noticed, and leave the rest to the people the alert reaches.
  */
  if (code === CODE.forbidden) {
    return {
      action: "reconnect",
      delayMs: jitter(30 * MINUTE, random),
      failure: true,
      refreshVersion: false,
      why: "WhatsApp refused this number",
    };
  }

  return {
    action: "reconnect",
    delayMs: backoff(failures, random),
    failure: true,
    refreshVersion: false,
    why: "connection dropped",
  };
}
