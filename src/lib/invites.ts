import { randomBytes, createHash, timingSafeEqual } from "node:crypto";
import type { PoolClient } from "pg";
import { withSystem } from "./db";

/**
 * Invitation and password-reset tokens.
 *
 * The raw token exists only in the emailed URL. The database stores its SHA-256
 * hash, so a leaked backup cannot be replayed into account takeover. Lookups run
 * in the system context because the visitor is signed out — there is no clinic
 * context to scope by.
 */

const INVITE_TTL_DAYS = 7;
const RESET_TTL_MINUTES = 60;

export type Purpose = "invite" | "reset";

function hashToken(raw: string): string {
  return createHash("sha256").update(raw).digest("hex");
}

/** Issues a token and returns the raw value — the only time it is available. */
export async function createAuthToken(
  c: PoolClient,
  opts: { userId: string; clinicId?: string | null; purpose: Purpose; createdBy?: string | null }
): Promise<string> {
  const raw = randomBytes(32).toString("base64url");
  const ttl =
    opts.purpose === "invite"
      ? `${INVITE_TTL_DAYS} days`
      : `${RESET_TTL_MINUTES} minutes`;

  /*
    Supersede any outstanding token of the same kind *for the same clinic*, so an
    old email from that clinic stops working. The clinic is part of the key: one
    person can be invited by two clinics at once, and the second invitation used
    to kill the first clinic's link, so the email from clinic A answered "no
    longer valid" because clinic B had also invited them. Reset tokens carry no
    clinic, so they still supersede each other.
  */
  await c.query(
    `update auth_tokens set used_at = now()
     where user_id = $1 and purpose = $2 and clinic_id is not distinct from $3
       and used_at is null`,
    [opts.userId, opts.purpose, opts.clinicId ?? null]
  );

  await c.query(
    `insert into auth_tokens (user_id, clinic_id, purpose, token_hash, expires_at, created_by)
     values ($1, $2, $3, $4, now() + $5::interval, $6)`,
    [opts.userId, opts.clinicId ?? null, opts.purpose, hashToken(raw), ttl, opts.createdBy ?? null]
  );
  return raw;
}

/** The shortest password anyone may choose. */
export const PASSWORD_MIN = 8;
/** In HIPAA mode (0132): for anyone who works at, or is joining, a clinic with it on. */
export const HIPAA_PASSWORD_MIN = 12;

export type TokenInfo = {
  id: string;
  userId: string;
  clinicId: string | null;
  purpose: Purpose;
  email: string;
  fullName: string;
  clinicName: string | null;
  clinicSlug: string | null;
  locale: "ar" | "en";
  /**
   * The account already has a password — set through another clinic's invitation
   * that arrived at the same time. This link then has nothing to set up: the
   * membership is already active, and the person only needs to sign in.
   */
  hasPassword: boolean;
  /** PASSWORD_MIN, or HIPAA_PASSWORD_MIN when any of their clinics is in HIPAA mode. */
  minPassword: number;
};

/** Resolves a raw token, or null when missing, expired or already used. */
export async function readAuthToken(raw: string, purpose: Purpose): Promise<TokenInfo | null> {
  if (!raw || raw.length < 20) return null;
  return withSystem(async (c) => {
    const r = await c.query(
      `select t.id, t.user_id, t.clinic_id, t.purpose, t.token_hash,
              u.email, u.full_name, u.locale, u.password_hash is not null as has_password,
              cl.name as clinic_name, cl.slug as clinic_slug,
              coalesce(cl.hipaa_mode, false) or exists (
                select 1 from clinic_members m join clinics hc on hc.id = m.clinic_id
                 where m.user_id = t.user_id and m.active and hc.hipaa_mode and hc.deleted_at is null
              ) as hipaa
       from auth_tokens t
       join users u on u.id = t.user_id
       left join clinics cl on cl.id = t.clinic_id
       where t.token_hash = $1 and t.purpose = $2
         and t.used_at is null and t.expires_at > now()`,
      [hashToken(raw), purpose]
    );
    if (!r.rowCount) return null;
    const row = r.rows[0];

    // Constant-time compare so a timing signal can't confirm a partial guess.
    const a = Buffer.from(row.token_hash, "hex");
    const b = Buffer.from(hashToken(raw), "hex");
    if (a.length !== b.length || !timingSafeEqual(a, b)) return null;

    return {
      id: row.id,
      userId: row.user_id,
      clinicId: row.clinic_id,
      purpose: row.purpose,
      email: row.email,
      fullName: row.full_name,
      clinicName: row.clinic_name,
      clinicSlug: row.clinic_slug,
      locale: row.locale === "en" ? "en" : "ar",
      hasPassword: row.has_password === true,
      minPassword: row.hipaa ? HIPAA_PASSWORD_MIN : PASSWORD_MIN,
    };
  });
}

/**
 * Sets the password and burns the token in one transaction, so a double-submit
 * or a replayed link cannot consume it twice.
 */
export async function consumeAuthToken(
  raw: string,
  purpose: Purpose,
  passwordHash: string
): Promise<{
  ok: boolean;
  userId?: string;
  clinicSlug?: string | null;
  /** Whoever issued this token — the person to tell that the invitation was accepted. */
  issuedBy?: string | null;
}> {
  return withSystem(async (c) => {
    /*
      An invitation only ever sets a *first* password. With invitations now
      outstanding from several clinics at once, the second link can be opened
      after the first has been accepted — and without this guard it would
      quietly replace the password the person had just chosen. A reset link is
      the way to change an existing password, never an invitation.
    */
    const r = await c.query(
      `update auth_tokens t set used_at = now()
         from users u
        where t.token_hash = $1 and t.purpose = $2 and t.used_at is null and t.expires_at > now()
          and u.id = t.user_id and ($2 <> 'invite' or u.password_hash is null)
       returning t.user_id, t.clinic_id, t.created_by`,
      [hashToken(raw), purpose]
    );
    if (!r.rowCount) return { ok: false };
    const { user_id, clinic_id, created_by } = r.rows[0];

    await c.query(
      `update users set password_hash = $2, email_verified_at = coalesce(email_verified_at, now())
       where id = $1`,
      [user_id, passwordHash]
    );

    // Accepting an invitation activates the membership it was issued for.
    if (clinic_id) {
      await c.query(
        `update clinic_members set active = true where user_id = $1 and clinic_id = $2`,
        [user_id, clinic_id]
      );
    }

    const slug = clinic_id
      ? (await c.query(`select slug from clinics where id = $1`, [clinic_id])).rows[0]?.slug ?? null
      : null;
    return { ok: true, userId: user_id, clinicSlug: slug, issuedBy: created_by ?? null };
  });
}

/**
 * Recognises this process's own repeat of a submission it already completed.
 *
 * A form that reaches the server twice — React re-invoking an action, an
 * impatient double-click, a client retry after a dropped response — consumes the
 * token on the first pass and fails on the second. Reporting that failure tells
 * somebody their invitation is no longer valid seconds after it worked
 * perfectly, and leaves them staring at a dead end with a working password they
 * do not know they have.
 *
 * This is deliberately narrow. It proves the token was spent moments ago *and*
 * that the caller already knows the resulting password — so it tells an attacker
 * holding a stolen link nothing, because passing it requires the very secret the
 * link would have been used to set.
 */
const REPLAY_WINDOW_SECONDS = 120;

export async function wasJustConsumed(
  raw: string,
  purpose: Purpose,
  password: string,
  verify: (pw: string, hash: string | null) => boolean
): Promise<{ userId: string; clinicSlug: string | null } | null> {
  if (!raw || raw.length < 20) return null;
  return withSystem(async (c) => {
    const r = await c.query(
      `select t.user_id, u.password_hash, cl.slug
         from auth_tokens t
         join users u on u.id = t.user_id
         left join clinics cl on cl.id = t.clinic_id
        where t.token_hash = $1 and t.purpose = $2
          and t.used_at is not null
          and t.used_at > now() - ($3::text || ' seconds')::interval`,
      [hashToken(raw), purpose, String(REPLAY_WINDOW_SECONDS)]
    );
    if (!r.rowCount) return null;
    const row = r.rows[0];
    if (!verify(password, row.password_hash)) return null;
    return { userId: row.user_id as string, clinicSlug: (row.slug as string) ?? null };
  });
}

/** Removes spent and expired rows. Called opportunistically, cheap. */
export async function pruneAuthTokens(c: PoolClient): Promise<void> {
  await c.query(
    `delete from auth_tokens where expires_at < now() - interval '30 days' or used_at < now() - interval '30 days'`
  );
}
