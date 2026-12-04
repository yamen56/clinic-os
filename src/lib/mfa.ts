import { cookies } from "next/headers";
import { createHash, randomBytes, randomInt } from "node:crypto";
import { withSystem } from "./db";
import { otpMatches, sealOtp } from "./otp-code";
import { emailConfigured, renderEmail, sendEmail } from "./email";
import { rateLimitShared } from "./rate-limit-shared";
import { auditSignIn } from "./auth-throttle";
import { requestMeta, trimUserAgent } from "./request-meta";
import { adminMfaRequired, type SessionInfo } from "./auth";

/*
  The emailed second step (HIPAA mode, 2026-12-04).

  A HIPAA-mode clinic, and the agency panel in production, open only for a
  session that has proved the mailbox: six digits emailed to the account's
  address, typed into /verify.

  The rules:
  - A code lives on the session it was sent for, as an HMAC. It opens that
    session and no other.
  - It dies after 10 minutes, or after 5 wrong tries, whichever comes first.
  - A new one can be asked for after 60 seconds, at most 10 an hour per person.
    That caps guessing at 50 tries an hour against a million codes.
  - Without email configured, development shows the code on the page instead
    (`devCode`). Production refuses: there it is the clinic's own front door.

  "Trust this device" skips the step on that browser for 30 days. The browser
  keeps a random token in `cos_device`; only its hash is stored, one row per
  person per browser, so two people sharing a desk computer decide for
  themselves.
*/

const CODE_TTL_MINUTES = 10;
const RESEND_AFTER_SECONDS = 60;
const MAX_ATTEMPTS = 5;
const SENDS_PER_HOUR = 10;
const SENDS_PER_IP_PER_HOUR = 40;
const DEVICE_COOKIE = "cos_device";
export const TRUST_DAYS = 30;

const HOUR = 3_600_000;

function sha256(v: string): string {
  return createHash("sha256").update(v).digest("hex");
}

export type SendCodeResult =
  | { ok: true; sentTo: string; devCode?: string; alreadySent?: boolean }
  | { ok: false; error: "wait" | "throttled" | "email_failed" | "no_email"; waitSeconds?: number };

/**
 * An address shown so the person knows which inbox to open, without reading it out
 * to whoever is behind them: the first two letters and the domain.
 */
export function maskEmail(email: string): string {
  const [local, domain] = email.split("@");
  if (!domain) return email;
  const head = local.slice(0, Math.min(2, local.length));
  return `${head}${"•".repeat(Math.max(1, Math.min(6, local.length - head.length)))}@${domain}`;
}

/**
 * Sends this session a sign-in code.
 *
 * `resend: false` is the page arriving: if a code went out in the last minute
 * (a reload, React running the effect twice), that one still stands, and
 * nothing new is sent. `resend: true` is the person pressing "send again".
 */
export async function sendSessionCode(
  s: SessionInfo,
  opts: { resend: boolean }
): Promise<SendCodeResult> {
  const sentTo = maskEmail(s.user.email);
  const last = await withSystem(async (c) => {
    const r = await c.query<{ age: number | null }>(
      `select extract(epoch from now() - mfa_code_sent_at)::float as age
         from sessions where id = $1 and mfa_code_hash is not null`,
      [s.sessionId]
    );
    return r.rows[0]?.age ?? null;
  });
  if (last !== null && last < RESEND_AFTER_SECONDS) {
    if (!opts.resend) return { ok: true, sentTo, alreadySent: true };
    return { ok: false, error: "wait", waitSeconds: Math.ceil(RESEND_AFTER_SECONDS - last) };
  }

  const ip = (await requestMeta())?.ip ?? "local";
  const perUser = await rateLimitShared(`mfa-send:${s.user.id}`, SENDS_PER_HOUR, HOUR);
  const perIp = await rateLimitShared(`mfa-send-ip:${ip}`, SENDS_PER_IP_PER_HOUR, HOUR);
  if (!perUser || !perIp) {
    await auditSignIn("auth.mfa.throttled", s.user.id, {}, { once: true });
    return { ok: false, error: "throttled" };
  }

  const production = process.env.NODE_ENV === "production";
  if (!emailConfigured() && production) return { ok: false, error: "no_email" };

  const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
  await withSystem((c) =>
    c.query(
      `update sessions
          set mfa_code_hash = $2, mfa_code_sent_at = now(), mfa_code_attempts = 0
        where id = $1`,
      [s.sessionId, sealOtp(code)]
    )
  );

  if (!emailConfigured()) {
    // Development only, as above: the page shows it, the way /forgot shows its link.
    await auditSignIn("auth.mfa.sent", s.user.id, { delivered: false });
    return { ok: true, sentTo, devCode: code };
  }
  const mail = renderEmail({
    type: "sign-in-code",
    locale: s.user.locale,
    name: s.user.fullName,
    clinic: "Clinicti",
    url: "",
    code,
  });
  const sent = await sendEmail({ to: s.user.email, ...mail });
  await auditSignIn("auth.mfa.sent", s.user.id, { delivered: sent.ok });
  if (!sent.ok) return { ok: false, error: "email_failed" };
  return { ok: true, sentTo };
}

export type VerifyCodeResult =
  | { ok: true }
  | { ok: false; error: "wrong" | "expired" | "too_many"; attemptsLeft?: number };

/**
 * Checks a typed code against this session's.
 *
 * The attempt is counted before it is judged, in one statement. Two guesses
 * sent at once can't both slip under the limit, and a refresh can't reset it.
 */
export async function verifySessionCode(
  s: SessionInfo,
  typed: string,
  opts: { trust: boolean }
): Promise<VerifyCodeResult> {
  const row = await withSystem(async (c) => {
    const r = await c.query<{ hash: string; attempts: number; expired: boolean }>(
      `update sessions set mfa_code_attempts = mfa_code_attempts + 1
        where id = $1 and mfa_code_hash is not null
        returning mfa_code_hash as hash, mfa_code_attempts as attempts,
                  mfa_code_sent_at < now() - interval '${CODE_TTL_MINUTES} minutes' as expired`,
      [s.sessionId]
    );
    return r.rows[0] ?? null;
  });
  const clear = () =>
    withSystem((c) =>
      c.query(
        `update sessions set mfa_code_hash = null, mfa_code_sent_at = null, mfa_code_attempts = 0
          where id = $1`,
        [s.sessionId]
      )
    );

  if (!row) return { ok: false, error: "expired" };
  if (row.expired) {
    await clear();
    return { ok: false, error: "expired" };
  }
  if (row.attempts > MAX_ATTEMPTS) {
    await clear();
    return { ok: false, error: "too_many" };
  }
  if (!otpMatches(row.hash, typed)) {
    await auditSignIn("auth.mfa.failed", s.user.id, { attempt: row.attempts });
    if (row.attempts >= MAX_ATTEMPTS) {
      await clear();
      return { ok: false, error: "too_many" };
    }
    return { ok: false, error: "wrong", attemptsLeft: MAX_ATTEMPTS - row.attempts };
  }

  await withSystem((c) =>
    c.query(
      `update sessions
          set mfa_at = now(), mfa_code_hash = null, mfa_code_sent_at = null, mfa_code_attempts = 0,
              -- Waiting for the email is not leaving the screen (migration 0133).
              active_at = now()
        where id = $1`,
      [s.sessionId]
    )
  );
  await auditSignIn("auth.mfa.passed", s.user.id, { trusted: opts.trust });
  if (opts.trust) await trustThisDevice(s.user.id);
  return { ok: true };
}

/** This browser's device token, made on first need. */
async function deviceToken(create: boolean): Promise<string | null> {
  const jar = await cookies();
  const have = jar.get(DEVICE_COOKIE)?.value;
  if (have && /^[A-Za-z0-9_-]{30,}$/.test(have)) return have;
  if (!create) return null;
  const token = randomBytes(32).toString("base64url");
  jar.set(DEVICE_COOKIE, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    maxAge: TRUST_DAYS * 86400,
    path: "/",
  });
  return token;
}

/** Skips the second step on this browser for this person, for 30 days. */
export async function trustThisDevice(userId: string): Promise<void> {
  const token = await deviceToken(true);
  if (!token) return;
  const meta = await requestMeta();
  await withSystem((c) =>
    c.query(
      `insert into trusted_devices (user_id, token_hash, user_agent, ip, expires_at)
       values ($1, $2, $3, $4, now() + interval '${TRUST_DAYS} days')
       on conflict (user_id, token_hash)
         do update set expires_at = excluded.expires_at, last_used_at = now(),
                       user_agent = excluded.user_agent, ip = excluded.ip`,
      [userId, sha256(token), trimUserAgent(meta?.userAgent), meta?.ip ?? null]
    )
  );
  await auditSignIn("auth.device.trusted", userId);
}

/** Whether this person trusted this browser in the last 30 days. */
export async function deviceTrusted(userId: string): Promise<boolean> {
  const token = await deviceToken(false);
  if (!token) return false;
  return withSystem(async (c) => {
    const r = await c.query(
      `update trusted_devices set last_used_at = now()
        where user_id = $1 and token_hash = $2 and expires_at > now()
        returning id`,
      [userId, sha256(token)]
    );
    return (r.rowCount ?? 0) > 0;
  });
}

/** Ends every trust a person gave. A password reset does this along with their sessions. */
export async function forgetTrustedDevices(userId: string): Promise<void> {
  await withSystem((c) => c.query(`delete from trusted_devices where user_id = $1`, [userId]));
}

/**
 * Whether a sign-in by this person needs the second step before it is any use.
 *
 * True when they work at a HIPAA-mode clinic, or are an agency admin where the
 * panel asks for it. A doctor at an ordinary clinic is never asked.
 */
export async function secondStepNeeded(userId: string, isSuperAdmin: boolean): Promise<boolean> {
  if (isSuperAdmin && adminMfaRequired()) return true;
  return withSystem(async (c) => {
    const r = await c.query(
      `select 1 from clinic_members cm join clinics cl on cl.id = cm.clinic_id
        where cm.user_id = $1 and cm.active and cl.hipaa_mode and cl.deleted_at is null
        limit 1`,
      [userId]
    );
    return (r.rowCount ?? 0) > 0;
  });
}
