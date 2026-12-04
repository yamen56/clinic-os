import { createHmac, timingSafeEqual } from "node:crypto";
import { internalSecret } from "./internal-secret";

/**
 * One-time codes sent to a patient's WhatsApp, kept so they can be checked but
 * never read back.
 *
 * `booking_verifications.code` used to hold the six digits as sent. Anybody
 * holding a copy of the table — a backup, a support dump — held every live
 * code with it. It now holds an HMAC under the server secret: enough to check
 * what the patient types, useless to whoever has only the database.
 *
 * Rows written before this change hold the plain digits and live ten minutes,
 * so a plain value still matches; nothing new is ever written that way.
 */

const PREFIX = "h1:";

function digest(code: string): string {
  return createHmac("sha256", internalSecret()).update(`otp:${code}`).digest("hex");
}

/** What to store for a code that was just sent. */
export function sealOtp(code: string): string {
  return PREFIX + digest(code.trim());
}

/** Whether what the patient typed is the code behind `stored`. */
export function otpMatches(stored: string | null | undefined, typed: string | null | undefined): boolean {
  if (!stored || !typed) return false;
  const t = typed.trim();
  if (!/^\d{4,8}$/.test(t)) return false;
  const want = stored.startsWith(PREFIX) ? stored.slice(PREFIX.length) : null;
  if (want === null) return stored === t; // a code sent before sealing
  const a = Buffer.from(want, "hex");
  const b = Buffer.from(digest(t), "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}
