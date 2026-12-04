import { NextResponse } from "next/server";
import { getSession, passwordMatchesUser, verifyPassword } from "@/lib/auth";
import { readJsonCapped } from "@/lib/public-guard";
import { clientIp } from "@/lib/booking-public";
import { rateLimitShared } from "@/lib/rate-limit-shared";
import { auditSignIn } from "@/lib/auth-throttle";
import { withSystem } from "@/lib/db";
import { sendSessionCode, verifySessionCode } from "@/lib/mfa";

/** Wrong answers at the lock screen before the session is ended. */
const MAX_FAILURES = 5;

/**
 * Opens a locked screen (migration 0133), with the person's PIN, password or
 * an emailed code.
 *
 * A locked session is still a session: whoever sits down at the screen holds
 * it. So the fifth wrong answer ends it, every attempt is in the audit log,
 * and one address can't grind through many sessions.
 *
 *   { sendCode: true }                         email a code
 *   { method: "pin" | "password" | "code", secret }
 */
export async function POST(req: Request) {
  const s = await getSession();
  if (!s) return NextResponse.json({ error: "signed_out" }, { status: 401 });
  if (!(await rateLimitShared(`unlock-ip:${clientIp(req)}`, 30, 15 * 60_000))) {
    return NextResponse.json({ error: "rate_limited" }, { status: 429 });
  }
  const read = await readJsonCapped<{ method?: string; secret?: string; sendCode?: boolean }>(req, 4096);
  if (!read.ok) return read.res;

  if (read.body.sendCode) {
    const sent = await sendSessionCode(s, { resend: false });
    if (!sent.ok) {
      return NextResponse.json({ error: sent.error }, { status: sent.error === "throttled" ? 429 : 400 });
    }
    return NextResponse.json({ ok: true, sentTo: sent.sentTo, devCode: sent.devCode });
  }

  const method = read.body.method;
  const secret = String(read.body.secret ?? "");
  let ok = false;
  if (method === "pin") {
    const hash = await withSystem(async (c) => {
      const r = await c.query<{ kiosk_pin_hash: string | null }>(
        `select kiosk_pin_hash from users where id = $1`,
        [s.user.id]
      );
      return r.rows[0]?.kiosk_pin_hash ?? null;
    });
    ok = !!hash && /^\d{4,8}$/.test(secret) && verifyPassword(secret, hash);
  } else if (method === "password") {
    ok = await passwordMatchesUser(s.user.id, secret);
  } else if (method === "code") {
    ok = (await verifySessionCode(s, secret.replace(/\D/g, ""), { trust: false })).ok;
  } else {
    return NextResponse.json({ error: "invalid" }, { status: 400 });
  }

  if (ok) {
    await withSystem((c) =>
      c.query(`update sessions set active_at = now(), unlock_failures = 0 where id = $1`, [s.sessionId])
    );
    await auditSignIn("auth.unlock.passed", s.user.id, { method });
    return NextResponse.json({ ok: true });
  }

  const failures = await withSystem(async (c) => {
    const r = await c.query<{ n: number }>(
      `update sessions set unlock_failures = unlock_failures + 1 where id = $1 returning unlock_failures as n`,
      [s.sessionId]
    );
    return r.rows[0]?.n ?? MAX_FAILURES;
  });
  await auditSignIn("auth.unlock.failed", s.user.id, { method, attempt: failures });
  if (failures >= MAX_FAILURES) {
    await withSystem((c) => c.query(`delete from sessions where id = $1`, [s.sessionId]));
    await auditSignIn("auth.unlock.signed_out", s.user.id, { method });
    return NextResponse.json({ error: "signed_out" }, { status: 401 });
  }
  return NextResponse.json({ error: "wrong", left: MAX_FAILURES - failures }, { status: 403 });
}
