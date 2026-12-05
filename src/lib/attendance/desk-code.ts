import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * The reception screen's code (HR step 3a, 2026-12-05).
 *
 * Every 30 seconds the screen shows a QR — a link carrying a 16-character
 * token — and four digits for whoever would rather type. Both are an HMAC of
 * the 30-second window under the screen's own secret, so nothing is stored per
 * code and any web process can check one. The window before is accepted too: a
 * code read at second 29 is still good when the phone gets there.
 *
 * Server-only (node:crypto).
 */

export const STEP_S = 30;

export const windowAt = (ms: number) => Math.floor(ms / 1000 / STEP_S);

const mac = (secret: string, msg: string) => createHmac("sha256", secret).update(msg).digest();

export function deskToken(secret: string, w: number): string {
  return mac(secret, `t:${w}`).toString("base64url").slice(0, 16);
}

export function deskDigits(secret: string, w: number): string {
  return String(mac(secret, `d:${w}`).readUInt32BE(0) % 10_000).padStart(4, "0");
}

/** What the screen shows now, and how long until it changes. */
export function codeNow(secret: string, ms = Date.now()) {
  const w = windowAt(ms);
  return { token: deskToken(secret, w), digits: deskDigits(secret, w), changesInMs: (w + 1) * STEP_S * 1000 - ms };
}

const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** A scanned token, this window or the one before. */
export function tokenMatches(secret: string, token: string, ms = Date.now()): boolean {
  const w = windowAt(ms);
  return [w, w - 1].some((x) => same(deskToken(secret, x), token));
}

/** Four typed digits, this window or the one before. */
export function digitsMatch(secret: string, digits: string, ms = Date.now()): boolean {
  if (!/^\d{4}$/.test(digits)) return false;
  const w = windowAt(ms);
  return [w, w - 1].some((x) => same(deskDigits(secret, x), digits));
}

export const newScreenSecret = () => randomBytes(32).toString("base64url");
export const newScreenToken = () => randomBytes(32).toString("base64url");
export const hashScreenToken = (token: string) => createHash("sha256").update(token).digest("hex");

/** The cookie a paired screen carries: `<screen id>.<token>`. */
export const SCREEN_COOKIE = "cos_screen";

export function parseScreenCookie(v: string | undefined): { id: string; token: string } | null {
  if (!v) return null;
  const m = /^([0-9a-f-]{36})\.([A-Za-z0-9_-]{20,80})$/i.exec(v);
  return m ? { id: m[1], token: m[2] } : null;
}
