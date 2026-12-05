import { cookies } from "next/headers";
import { cache } from "react";
import { createHash, randomBytes } from "node:crypto";
import bcrypt from "bcryptjs";
import type { PoolClient } from "pg";
import { withSystem, readOneShot, safeLiteral } from "./db";
import { requestMeta, trimUserAgent } from "./request-meta";
import { audit } from "./audit";
import {
  accessLevelOf,
  allCapabilities,
  resolveCapabilities,
  type Capability,
  type CapabilityMap,
  type MemberRole,
} from "./permissions";
import { maskByFeatures, resolveFeatures, type FeatureMap } from "./features";
import {
  resolveAdminCapabilities,
  type AdminCapability,
  type AdminCapabilityMap,
} from "./admin-permissions";

const COOKIE = "cos_session";
const SESSION_DAYS = 30;

/**
 * How long a session may sit unused before it stops working.
 *
 * The absolute thirty days caps how long a stolen cookie can *ever* be worth
 * something. This caps how long an *unattended* one is, which is the shape
 * nearly every real credential theft takes — a lost laptop, a shared machine
 * nobody signed out of, a token copied and kept for later. Thirty days of that
 * is a long time to hold a clinic's patient records.
 *
 * Seven days is chosen against the job rather than against a standard: anybody
 * who uses this product as part of their work touches it within a week, and
 * anybody who does not is barely inconvenienced by signing in again. Shorter
 * would start logging out the part-time doctor who works Saturdays, and a
 * security control that trains people to resent it is one they route around.
 */
const SESSION_IDLE_DAYS = Math.max(1, Number(process.env.SESSION_IDLE_DAYS) || 7);

/**
 * How stale `last_seen_at` may get before a request bothers to refresh it.
 *
 * Writing it on every request would add a row update to every page view and
 * every poll, on the hottest path in the application, to record something that
 * only matters at day resolution. Fifteen minutes makes the write rare enough
 * to be free and still keeps the idle window accurate to well within an hour.
 */
const TOUCH_AFTER_MINUTES = 15;

/**
 * How recently the password must have been given for a dangerous action.
 *
 * Long enough to do the thing you sat down to do — export the list, then export
 * it again in the other format — and short enough that a machine left unlocked
 * over lunch is not still authorised for it.
 */
const REAUTH_WINDOW_MINUTES = Math.max(1, Number(process.env.REAUTH_WINDOW_MINUTES) || 10);

/**
 * The clinic fields every workspace screen needs. Carried on the session so
 * that resolving access does not cost a second query — the timezone and
 * currency alone were being re-fetched on most pages.
 */
export type ClinicProfile = {
  id: string;
  name: string;
  nameAr: string | null;
  slug: string;
  timezone: string;
  currency: string;
  brandColor: string;
  logoPath: string | null;
  defaultLocale: "ar" | "en";
  subscriptionStatus: string;
  /**
   * Which words this workspace uses for the same objects. "medical" everywhere
   * but Clinicti's own workspace — see migrations/0030 and lib/i18n/vocab.
   */
  vocabulary: "medical" | "agency";
  /** The modules the agency licensed to this clinic. See lib/features. */
  features: FeatureMap;
  /** Set once the agency has deleted it; the workspace is closed from then on. */
  deletedAt: string | null;
  /** The branch group it is in (migration 0120), or null for a clinic on its own. */
  groupId: string | null;
  /**
   * The clinic's HIPAA mode (migration 0132, docs/security/hipaa-mode.md).
   * Carried here so requireClinic can demand the emailed second step without
   * a second query.
   */
  hipaaMode: boolean;
  /** Minutes without use before a screen locks, in HIPAA mode (migration 0133). */
  idleLockMinutes: number;
  /**
   * Attendance is on with the phone as a way to clock in (HR, 0137) — so the
   * installed app asks for location with the rest. The module still decides
   * whether anybody sees HR at all.
   */
  phoneClock: boolean;
};

export type Membership = ClinicProfile & {
  memberId: string;
  clinicId: string;
  clinicName: string;
  clinicNameAr: string | null;
  clinicSlug: string;
  /** The job, not the access set. See lib/permissions. */
  role: MemberRole;
  /**
   * Whether the access set is the "everything" level rather than a list of
   * ticks. Distinct from `caps`, which cannot tell the two apart once resolved:
   * a member with every box ticked and a member on `full` both read as all-true,
   * and only one of them was handed the clinic.
   */
  accessLevel: "full" | "custom";
  isOwner: boolean;
  caps: CapabilityMap;
};

export type SessionInfo = {
  sessionId: string;
  user: {
    id: string;
    email: string;
    fullName: string;
    phone: string | null;
    isSuperAdmin: boolean;
    locale: "ar" | "en";
    settings: Record<string, unknown>;
  };
  impersonatedBy: string | null;
  /**
   * The open support visit this session was issued for, if any. It names the
   * one clinic an agency admin may be inside on this session; see
   * migrations/0067 and `requireClinic`.
   */
  supportVisit: { id: string; clinicId: string } | null;
  /**
   * When this session passed the emailed second step, or null if it hasn't.
   * A HIPAA-mode clinic refuses a session without it (`requireClinic`).
   */
  mfaAt: string | null;
  /**
   * Seconds since a screen on this session was last used, by the database
   * clock (`sessions.active_at`, migration 0133). Only heartbeats move it.
   */
  idleSeconds: number;
  memberships: Membership[];
  /**
   * What this person may do in the agency panel. All false for everybody who
   * is not a super admin, so a page can read it without checking the flag first.
   */
  adminCaps: AdminCapabilityMap;
};

export function hashPassword(pw: string): string {
  /*
    Cost 12, measured at ~300ms to hash and ~290ms to verify on this machine
    against ~70ms at cost 10.

    That quarter-second buys nothing against online guessing — `auth-throttle`
    already stops that at ten failures — so it is worth paying only for the
    threat it actually addresses, which is someone holding a copy of the table.
    The database is hosted outside Jordan on a third party, so "the hashes are
    stolen" is a scenario to price in rather than dismiss, and each step up the
    cost doubles what that offline work costs them.

    A clinic signs in a handful of times a day, so the human cost is a login
    that is slower than a keystroke and faster than the page it lands on.

    Existing hashes are unaffected and stay at their stored cost — bcrypt reads
    it back out of the hash — so this strengthens accounts only as their
    passwords are next set. It is not retroactive.
  */
  return bcrypt.hashSync(pw, 12);
}

/**
 * A null hash means the account was invited but has not set a password yet.
 * Refuse it explicitly — bcrypt would otherwise throw on a null input, and an
 * unaccepted invitation must never be a way in.
 */
export function verifyPassword(pw: string, hash: string | null): boolean {
  if (!hash) return false;
  return bcrypt.compareSync(pw, hash);
}

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

type SessionOpts = {
  impersonatedBy?: string;
  userAgent?: string;
  /** Where the sign-in came from. `createSession` reads it off the request. */
  ip?: string;
  supportVisitId?: string;
  /**
   * The session starts having passed the second step: a trusted device, a link
   * that proved the mailbox, or a support session carrying over the admin's.
   */
  mfaAt?: string | Date | null;
};

/**
 * Issues a session on a client the caller already holds, so that opening a
 * support visit and the session it is entered on commit together — a visit
 * without its session would read as an agency admin sitting inside the clinic
 * until it expired.
 *
 * A support session ends when its visit does: it copies the visit's expiry
 * rather than getting the thirty days.
 */
export async function insertSession(
  c: PoolClient,
  userId: string,
  opts: SessionOpts = {}
): Promise<string> {
  const token = randomBytes(32).toString("hex");
  await c.query(
    `insert into sessions (token_hash, user_id, impersonated_by, expires_at, user_agent, support_visit_id, ip, mfa_at)
     values ($1, $2, $3,
             coalesce((select expires_at from support_visits where id = $5),
                      now() + interval '${SESSION_DAYS} days'),
             $4, $5, $6, $7)`,
    [
      hashToken(token),
      userId,
      opts.impersonatedBy ?? null,
      trimUserAgent(opts.userAgent),
      opts.supportVisitId ?? null,
      opts.ip ?? null,
      opts.mfaAt ?? null,
    ]
  );
  return token;
}

export async function createSession(userId: string, opts: SessionOpts = {}): Promise<string> {
  const meta = await requestMeta();
  return withSystem((c) =>
    insertSession(c, userId, {
      ...opts,
      ip: opts.ip ?? meta?.ip ?? undefined,
      userAgent: opts.userAgent ?? meta?.userAgent ?? undefined,
    })
  );
}

/**
 * Ends every session of somebody who no longer has anywhere to be.
 *
 * Disabling or removing a member used to leave their sessions alive for up to
 * thirty days: the clinic was closed to them on their next request, but the
 * cookie still opened `/`, `/api/me/*`, and any other clinic they had been in.
 * After a member change this asks one question — does this person still have
 * an active membership anywhere, or the agency? — and if not, signs them out
 * everywhere. A doctor who still works at another branch keeps their session
 * there; requireClinic already refuses them this one.
 *
 * withSystem, because sessions are visible only to their own user.
 */
export async function revokeSessionsIfNoAccess(userId: string): Promise<number> {
  return withSystem(async (c) => {
    const r = await c.query(
      `delete from sessions s
        where s.user_id = $1
          and not exists (select 1 from users u where u.id = $1 and u.is_super_admin)
          and not exists (select 1 from clinic_members cm where cm.user_id = $1 and cm.active)`,
      [userId]
    );
    return r.rowCount ?? 0;
  });
}

export async function setSessionCookie(token: string) {
  (await cookies()).set(COOKIE, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    maxAge: SESSION_DAYS * 86400,
    path: "/",
  });
}

export async function clearSessionCookie() {
  (await cookies()).delete(COOKIE);
}

export async function destroySession() {
  const token = (await cookies()).get(COOKIE)?.value;
  if (token) {
    await withSystem((c) => c.query("delete from sessions where token_hash = $1", [hashToken(token)]));
  }
  await clearSessionCookie();
}

/**
 * Being signed in is not always a strong enough claim.
 *
 * A session proves somebody signed in on this device at some point in the last
 * week. For most of the product that is the right question. For "hand me every
 * patient record in this clinic as one file", or "destroy this tenant", it is
 * not: those are the actions where an unlocked laptop, a borrowed machine or a
 * stolen cookie turns into the whole database, and they are rare enough that
 * asking for the password again costs the real user almost nothing.
 *
 * Deliberately a separate query rather than a column on the cached session.
 * This is read on a handful of endpoints; putting it in `getSession` would add
 * it to the hot path of every page render to serve the rarest case.
 */
export async function hasRecentAuth(sessionId: string): Promise<boolean> {
  return withSystem(async (c) => {
    const r = await c.query(
      `select 1 from sessions
        where id = $1 and reauth_at is not null
          and reauth_at > now() - interval '${REAUTH_WINDOW_MINUTES} minutes'`,
      [sessionId]
    );
    return r.rowCount === 1;
  });
}

/** Records that the password was just given again. */
export async function markReauthenticated(sessionId: string): Promise<void> {
  await withSystem((c) =>
    c.query(`update sessions set reauth_at = now() where id = $1`, [sessionId])
  );
}

/**
 * Checks a password against the signed-in user's own hash.
 *
 * Reads the hash fresh rather than trusting anything on the session, and treats
 * an account with no password — an invitation that was never accepted, or a
 * Google-only sign-in — as a refusal. `verifyPassword` already returns false
 * for a null hash; this is where that matters most, because the caller is about
 * to be handed the entire patient list.
 */
export async function passwordMatchesUser(userId: string, password: string): Promise<boolean> {
  if (!password) return false;
  const hash = await withSystem(async (c) => {
    const r = await c.query(`select password_hash from users where id = $1`, [userId]);
    return (r.rows[0]?.password_hash as string | null) ?? null;
  });
  return verifyPassword(password, hash);
}

/** The clinic columns a membership carries, as a json object. Shared with `requireClinic`. */
const CLINIC_JSON = `json_build_object(
  'id', cl.id, 'name', cl.name, 'nameAr', cl.name_ar, 'slug', cl.slug,
  'timezone', cl.timezone, 'currency', cl.currency, 'brandColor', cl.brand_color,
  'logoPath', cl.logo_path, 'defaultLocale', cl.default_locale,
  'subscriptionStatus', cl.subscription_status, 'vocabulary', cl.vocabulary,
  'features', cl.features, 'deletedAt', cl.deleted_at, 'groupId', cl.group_id,
  'hipaaMode', cl.hipaa_mode, 'idleLockMinutes', cl.idle_lock_minutes,
  'phoneClock', coalesce((cl.attendance->>'on')::boolean, false) and coalesce(cl.attendance->'ways' ? 'phone', false)
)`;

type SessionRow = {
  session_id: string;
  mfa_at: string | null;
  idle_seconds: number;
  impersonated_by: string | null;
  support_visit_id: string | null;
  support_clinic_id: string | null;
  id: string;
  email: string;
  full_name: string;
  phone_e164: string | null;
  is_super_admin: boolean;
  admin_permissions: Record<string, unknown> | null;
  locale: "ar" | "en";
  settings: Record<string, unknown> | null;
  memberships: {
    memberId: string;
    role: MemberRole;
    isOwner: boolean;
    permissions: Record<string, unknown> | null;
    clinic: ClinicProfile;
  }[];
};

/**
 * Validates the session cookie. Cached per request.
 *
 * This runs before every page render, so it is deliberately one query in one
 * round trip: memberships come back nested rather than as a follow-up select,
 * and `readOneShot` sends the transaction with it. The token hash is a SHA-256
 * digest, which is why it can be inlined.
 */
export const getSession = cache(async (): Promise<SessionInfo | null> => {
  const token = (await cookies()).get(COOKIE)?.value;
  if (!token) return null;
  const th = safeLiteral(hashToken(token));

  /*
    The idle refresh rides along as a data-modifying CTE rather than a second
    query. Postgres runs every part of a statement against the same snapshot, so
    the select below cannot see this update — which is exactly what is wanted:
    the freshness test reads the value as it was on arrival, and the write only
    moves it forward for next time.

    Both conditions on the update matter. `last_seen_at > now() - idle` stops a
    session that has *already* gone stale from being resurrected by the very
    request that should be refused. The `< now() - touch` clause is what keeps
    this from writing a row on every page view.

    A support visit's last-used time moves with it, at the same cadence, so the
    record keeps an answer to "when were they last in there" after the session
    itself has been swept away.
  */
  const rows = await readOneShot<SessionRow>(
    { isAdmin: true },
    `with touched as (
       update sessions set last_seen_at = now()
        where token_hash = ${th}
          and expires_at > now()
          and last_seen_at > now() - interval '${SESSION_IDLE_DAYS} days'
          and last_seen_at < now() - interval '${TOUCH_AFTER_MINUTES} minutes'
       returning support_visit_id
     ),
     touched_visit as (
       update support_visits sv set last_seen_at = now()
         from touched t
        where sv.id = t.support_visit_id and sv.ended_at is null
     )
     select s.id as session_id, s.impersonated_by, s.mfa_at,
            greatest(0, extract(epoch from now() - s.active_at))::int as idle_seconds,
            sv.id as support_visit_id, sv.clinic_id as support_clinic_id,
            u.id, u.email, u.full_name, u.phone_e164, u.is_super_admin, u.admin_permissions,
            u.locale, u.settings,
            coalesce((
              select json_agg(json_build_object(
                'memberId', cm.id, 'role', cm.role, 'isOwner', cm.is_owner,
                'permissions', cm.permissions,
                'clinic', ${CLINIC_JSON}
              ) order by cl.name)
              from clinic_members cm join clinics cl on cl.id = cm.clinic_id
              where cm.user_id = u.id and cm.active
            ), '[]'::json) as memberships
     from sessions s join users u on u.id = s.user_id
     left join support_visits sv on sv.id = s.support_visit_id and sv.ended_at is null
     where s.token_hash = ${th}
       and s.expires_at > now()
       and s.last_seen_at > now() - interval '${SESSION_IDLE_DAYS} days'`
  );
  if (rows.length === 0) return null;
  const row = rows[0];

  return {
    sessionId: row.session_id,
    mfaAt: row.mfa_at ? new Date(row.mfa_at).toISOString() : null,
    idleSeconds: Number(row.idle_seconds) || 0,
    impersonatedBy: row.impersonated_by,
    supportVisit:
      row.support_visit_id && row.support_clinic_id
        ? { id: row.support_visit_id, clinicId: row.support_clinic_id }
        : null,
    adminCaps: resolveAdminCapabilities(row.admin_permissions, {
      isSuperAdmin: row.is_super_admin,
    }),
    user: {
      id: row.id,
      email: row.email,
      fullName: row.full_name,
      phone: row.phone_e164,
      isSuperAdmin: row.is_super_admin,
      locale: row.locale,
      settings: row.settings ?? {},
    },
    memberships: (row.memberships ?? []).map((m) => {
      // The column holds only the exceptions ({} for a clinic with everything),
      // so it is expanded once here and the complete map is what every consumer
      // sees — no screen has to remember that a missing key means "on".
      const features = resolveFeatures(m.clinic.features as unknown as Record<string, unknown>);
      return {
      ...m.clinic,
      features,
      memberId: m.memberId,
      clinicId: m.clinic.id,
      clinicName: m.clinic.name,
      clinicNameAr: m.clinic.nameAr,
      clinicSlug: m.clinic.slug,
      role: m.role,
      isOwner: !!m.isOwner,
      accessLevel: accessLevelOf(m.permissions),
      /*
        Two gates, in this order. The member's own permissions resolve first and
        are stored untouched, then the clinic's licence masks whatever it does
        not include — so switching a module off hides it from the owner too, and
        switching it back on returns everybody to exactly the access they had
        rather than to a blank slate somebody has to re-tick.
      */
      caps: maskByFeatures(
        resolveCapabilities(m.permissions, { isOwner: !!m.isOwner, role: m.role }),
        features
      ),
      };
    }),
  };
});

/**
 * Where a signed-in user belongs. One rule, used by both the login action and
 * `/`, so signing in never bounces through a page that redirects again — a
 * redirect chain out of a Server Action is what made the post-login landing
 * unreliable.
 */
export function landingPathFor(u: { isSuperAdmin: boolean; clinicSlugs: string[] }): string {
  if (u.clinicSlugs.length === 1 && !u.isSuperAdmin) return `/c/${u.clinicSlugs[0]}`;
  if (u.clinicSlugs.length === 0 && u.isSuperAdmin) return "/admin";
  return "/";
}

/**
 * A post-login destination is attacker-controllable (it arrives as `?next=`),
 * so only same-origin absolute paths are honoured. `//host` and `/\host` are
 * protocol-relative URLs, not paths.
 */
export function safeNextPath(next: string | undefined | null): string | null {
  if (!next || !next.startsWith("/")) return null;
  if (next.startsWith("//") || next.startsWith("/\\")) return null;
  if (next === "/login" || next.startsWith("/login/")) return null;
  return next;
}

export class AuthError extends Error {
  constructor(
    /**
     * - `support_required`: an agency admin outside a support visit for this clinic.
     * - `mfa_required`: signed in, but this session hasn't passed the emailed
     *   second step that a HIPAA-mode clinic, or the agency panel, asks for.
     * - `locked`: a HIPAA-mode clinic's screen went unused for longer than the
     *   clinic allows; /unlock or the lock screen opens it again.
     */
    public code:
      | "unauthenticated"
      | "forbidden"
      | "suspended"
      | "deleted"
      | "support_required"
      | "mfa_required"
      | "locked"
  ) {
    super(code);
  }
}

export async function requireUser(): Promise<SessionInfo> {
  const s = await getSession();
  if (!s) throw new AuthError("unauthenticated");
  return s;
}

/**
 * Whether the agency panel asks for the emailed second step.
 *
 * - **Why:** an agency admin can open any clinic's workspace through a support
 *   visit, so their password alone opens more patient records than anyone's.
 * - **When:** on in production. `ADMIN_MFA=1` turns it on in development,
 *   `ADMIN_MFA=0` turns it off anywhere.
 * - **Without email:** off. A code that can't be delivered would lock the
 *   agency out of the one panel that can repair email. The ops alert
 *   `email_unconfigured` is urgent for exactly that reason.
 */
export function adminMfaRequired(): boolean {
  if (process.env.ADMIN_MFA === "0") return false;
  if (process.env.ADMIN_MFA === "1") return true;
  return process.env.NODE_ENV === "production" && Boolean(process.env.RESEND_API_KEY);
}

export async function requireSuperAdmin(): Promise<SessionInfo> {
  const s = await requireUser();
  if (!s.user.isSuperAdmin) throw new AuthError("forbidden");
  if (adminMfaRequired() && !s.mfaAt) throw new AuthError("mfa_required");
  return s;
}

/**
 * A super admin who may do a specific thing in the agency panel.
 *
 * The spelling every admin server action uses, for the same reason `can()`
 * exists on the clinic side: a mutation that only checks `requireSuperAdmin`
 * is a mutation any limited admin can call directly, and the difference between
 * the two calls has to be visible at a glance in review.
 */
export async function requireAdminCap(cap: AdminCapability): Promise<SessionInfo> {
  const s = await requireSuperAdmin();
  if (!s.adminCaps[cap]) throw new AuthError("forbidden");
  return s;
}

export function canAdmin(s: SessionInfo, cap: AdminCapability): boolean {
  return s.adminCaps[cap] === true;
}

export type ClinicAccess = {
  session: SessionInfo;
  clinicId: string;
  clinicSlug: string;
  /** The clinic's own row — already loaded, so pages need not re-select it. */
  clinic: ClinicProfile;
  /** The job title. Gates read `caps`, never this. */
  role: MemberRole;
  /** See `Membership.accessLevel`. Read it through `hasFullControl`. */
  accessLevel: "full" | "custom";
  isOwner: boolean;
  memberId: string | null;
  caps: CapabilityMap;
  isImpersonating: boolean;
};

/**
 * Whether this access may do something.
 *
 * A function rather than a bare lookup because it is the one spelling every
 * server gate uses — `if (!can(access, "invoices"))` greps as a permission check
 * in a way that `access.caps.invoices` does not.
 */
export function can(access: ClinicAccess, cap: Capability): boolean {
  return access.caps[cap] === true;
}

/**
 * Whether this member holds the clinic rather than a set of permissions.
 *
 * True for an owner, and for anybody the owner put on `full` access. Not a
 * capability and deliberately not grantable: a few figures — what the clinic
 * kept after everything, and what every colleague is paid — are the owner's own
 * business, and "grant this one person the payroll" is not a request the product
 * should be able to satisfy without also handing over the clinic.
 *
 * Always AND it with the relevant capability rather than using it alone, so a
 * module the agency has de-licensed stays de-licensed for the owner too.
 */
export function hasFullControl(access: ClinicAccess): boolean {
  return access.isOwner || access.accessLevel === "full";
}

/** Minutes past the clinic's lock time before the server refuses: the browser always locks first. */
export const LOCK_GRACE_MINUTES = 2;
/** Hours without use after which a HIPAA-mode session is over, not just locked. */
export const IDLE_SIGN_OUT_HOURS = 12;

/**
 * The lock screen's backstop on the server (migration 0133).
 *
 * The browser locks on its own clock and tells the server. This catches
 * whatever it missed: a closed laptop, a tab with its timers frozen, a cookie
 * used from somewhere else. Past 12 hours the session is deleted rather than
 * locked. Otherwise /login would see a live session, send the person back
 * into the clinic, and loop.
 */
async function enforceIdleLock(s: SessionInfo, minutes: number): Promise<void> {
  if (s.idleSeconds > IDLE_SIGN_OUT_HOURS * 3600) {
    await withSystem((c) => c.query(`delete from sessions where id = $1`, [s.sessionId]));
    await withSystem((c) =>
      audit(c, {
        userId: s.user.id,
        action: "auth.idle.signed_out",
        entity: "session",
        entityId: s.sessionId,
      })
    ).catch(() => {});
    throw new AuthError("unauthenticated");
  }
  if (s.idleSeconds > ((minutes || 15) + LOCK_GRACE_MINUTES) * 60) throw new AuthError("locked");
}

/**
 * Access check for a clinic workspace. An agency admin with no membership gets
 * owner-level access, but only inside a support visit opened for this clinic.
 */
export async function requireClinic(slug: string): Promise<ClinicAccess> {
  const s = await requireUser();
  const m = s.memberships.find((x) => x.clinicSlug === slug);
  if (m) {
    /*
      Deleted stops everybody, the agency included. The rows are still there for
      the length of the restore window, but the workspace is not a place anyone
      works any more — and a support session inside a clinic that is on its way
      to being purged would produce audit entries, messages and documents that
      are about to be destroyed. Restoring it is a button in /admin.
    */
    if (m.deletedAt) throw new AuthError("deleted");
    if (m.subscriptionStatus === "suspended" && !s.user.isSuperAdmin) throw new AuthError("suspended");
    /*
      HIPAA mode: no patient record opens for a session that hasn't proved the
      mailbox. Checked here, the one gate every page, API route and server
      action goes through, rather than at sign-in alone. A session that
      predates the switch being turned on is caught on its next request.
    */
    if (m.hipaaMode && !s.mfaAt) throw new AuthError("mfa_required");
    if (m.hipaaMode) await enforceIdleLock(s, m.idleLockMinutes);
    return {
      session: s,
      clinicId: m.clinicId,
      clinicSlug: slug,
      clinic: m,
      role: m.role,
      isOwner: m.isOwner,
      accessLevel: m.accessLevel,
      memberId: m.memberId,
      caps: m.caps,
      isImpersonating: !!s.impersonatedBy,
    };
  }
  if (s.user.isSuperAdmin) {
    // No membership row to read the clinic from, so fetch the same shape here.
    const clinic = await withSystem(async (c) => {
      const r = await c.query(
        `select ${CLINIC_JSON} as clinic from clinics cl where cl.slug = $1`,
        [slug]
      );
      return (r.rows[0]?.clinic ?? null) as ClinicProfile | null;
    });
    if (!clinic) throw new AuthError("forbidden");
    if (clinic.deletedAt) throw new AuthError("deleted");
    /*
      Only through the door that writes it down.

      Being a super admin used to be enough on its own: typing the address of
      any clinic opened it with owner access and recorded nothing, which made
      "Open workspace" — the audited way in — optional, and `clinics.impersonate`
      a switch that hid a button rather than one that withheld anything. Now the
      session has to have been issued for a support visit to this clinic, still
      open, by somebody who still holds the capability. A visit to one clinic is
      not a way into the next one by editing the URL.
    */
    if (s.supportVisit?.clinicId !== clinic.id || !s.adminCaps["clinics.impersonate"]) {
      throw new AuthError("support_required");
    }
    // The clinic's own rule binds its support visitors too.
    if (clinic.hipaaMode && !s.mfaAt) throw new AuthError("mfa_required");
    if (clinic.hipaaMode) await enforceIdleLock(s, clinic.idleLockMinutes);
    const features = resolveFeatures(clinic.features as unknown as Record<string, unknown>);
    return {
      session: s,
      clinicId: clinic.id,
      clinicSlug: slug,
      clinic: { ...clinic, features },
      role: "other",
      isOwner: true,
      accessLevel: "full",
      memberId: null,
      /*
        Masked like anybody else's. Support mode exists to see what the clinic
        sees; an agency screen showing a module the customer does not have is
        how you end up walking somebody through a page they cannot open. The
        licence is changed from /admin, not from inside the workspace.
      */
      caps: maskByFeatures(allCapabilities(), features),
      isImpersonating: true,
    };
  }
  throw new AuthError("forbidden");
}
