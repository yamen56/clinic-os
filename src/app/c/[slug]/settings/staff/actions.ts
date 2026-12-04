"use server";

import { revalidatePath } from "next/cache";
import type { PoolClient } from "pg";
import { requireClinic, can, hasFullControl, revokeSessionsIfNoAccess, type ClinicAccess } from "@/lib/auth";
import { maskByFeatures } from "@/lib/features";
import { createAuthToken } from "@/lib/invites";
import { sendEmail, renderEmail } from "@/lib/email";
import { appUrl } from "@/lib/urls";
import { inClinic } from "@/lib/clinic-api";
import { withSystem } from "@/lib/db";
import { audit } from "@/lib/audit";
import { parseWeeklyHours } from "@/lib/hours";
import { z } from "zod";
import {
  CAPABILITIES,
  accessLevelOf,
  allCapabilities,
  capabilitiesFor,
  fitGrant,
  resolveCapabilities,
  ROLE_DEFAULTS,
  toAccessSetting,
  withinReach,
  type Capability,
  type MemberRole,
} from "@/lib/permissions";
import { applyPay, payFitsRole, paySchema, syncSalaryBill, type Pay } from "./pay";
import { memberHistorySql } from "@/lib/member-history";
import { whiteLabelSql } from "@/lib/white-label";
import { isMemberLimitError, seatState } from "@/lib/plan-change";

const addStaffSchema = z.object({
  fullName: z.string().min(2).max(80),
  email: z.string().email(),
  role: z.enum(["doctor", "receptionist", "other"]),
  /*
    Access is set here rather than defaulted, because the default that used to
    exist was the job title, and that is exactly the coupling this replaced. A
    new member starts on the sensible set for their job and the owner adjusts
    it — but the owner is the one who decides, on the invitation screen, before
    the account exists.
  */
  access: z.enum(["full", "custom"]).default("custom"),
  caps: z.array(z.enum(CAPABILITIES)).optional(),
  title: z.string().max(60).optional().default(""),
  specialty: z.string().max(60).optional().default(""),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/).default("#0b1220"),
  /** Licence to practise and syndicate number, as printed on prescriptions. */
  licenseNo: z.string().max(40).optional().default(""),
  syndicateNo: z.string().max(40).optional().default(""),
  /*
    How they are paid, asked when they are added rather than discovered missing
    at the first payout (0086). The owner's alone; absent means "not now".
  */
  pay: paySchema.optional(),
});

/**
 * The caller as somebody who gives access, and the clinic's modules as
 * capabilities: the two things `fitGrant` and `withinReach` need. A member who
 * is not the owner gives only what they hold, and does not touch anybody who
 * holds more (lib/permissions, 2026-12-05).
 */
function reachOf(access: ClinicAccess) {
  return {
    granter: { isOwner: access.isOwner, full: hasFullControl(access), caps: access.caps },
    licensed: maskByFeatures(allCapabilities(), access.clinic.features),
  };
}

/** What a stored membership holds, unmasked, as `withinReach` compares it. */
function heldBy(raw: Record<string, unknown> | null, role: string) {
  return {
    full: accessLevelOf(raw) === "full",
    caps: resolveCapabilities(raw, { isOwner: false, role: role as MemberRole }),
  };
}

/**
 * Invites a staff member. No password is set here — the account cannot sign in
 * until the invitee follows the emailed link and chooses one themselves, so an
 * owner never handles a colleague's credentials.
 *
 * When email is not configured the invite link is returned instead, so staff
 * onboarding is never blocked on having a mail provider.
 */
export async function addStaffAction(
  slug: string,
  data: unknown
): Promise<{
  error?: string;
  existing?: boolean;
  /** The account already had a password, so it was told it was added rather than invited. */
  existingAccount?: boolean;
  inviteUrl?: string;
  emailed?: boolean;
}> {
  const access = await requireClinic(slug);
  if (!can(access, "settings.staff")) return { error: "forbidden" };
  const parsed = addStaffSchema.safeParse(data);
  if (!parsed.success) return { error: "invalid" };
  const d = parsed.data;
  // What a colleague is paid is the owner's to set, here as on the edit form.
  if (d.pay && !access.isOwner) return { error: "forbidden" };
  if (d.pay && !payFitsRole(d.pay, d.role)) return { error: "invalid" };
  /*
    `d.caps === undefined`, not `!d.caps.length`. The job's defaults are the
    fallback for a caller that expressed no opinion at all; an owner who opened
    the access editor and unticked every box expressed a very clear one, and
    sent `[]`. Treating that as silence granted the new member the whole
    receptionist set — conversations, calendar, patients, invoices, settings —
    on a screen that had just been left showing nothing ticked.
  */
  /*
    Only what the person adding them holds, unless that is the owner: a
    delegated staff manager inviting a second address of their own with full
    access was the way round every other rule on this screen.
  */
  const reach = reachOf(access);
  const fitted = fitGrant(
    reach.granter,
    { level: d.access, caps: capabilitiesFor(d.caps ? (d.caps as Capability[]) : ROLE_DEFAULTS[d.role]) },
    null,
    reach.licensed
  );
  if (!fitted) return { error: "beyond_reach" };
  const permissions = toAccessSetting(fitted.level, fitted.caps);

  /*
    The plan's user limit (lib/plans): a clinic at it cannot gain a member,
    though editing somebody already here is still an edit. Asked before any
    account is made, so a refused invitation leaves nothing behind; the
    trigger in 0118 holds the same line against a race.
  */
  const seats = await inClinic(access, async (c) => {
    const s = await seatState(c, access.clinicId);
    if (!s.full) return s;
    const here = await c.query(
      `select 1 from clinic_members m join users u on u.id = m.user_id
        where m.clinic_id = $1 and m.active and lower(u.email) = $2`,
      [access.clinicId, d.email.toLowerCase()]
    );
    return { ...s, full: !here.rowCount };
  });
  if (seats.full) return { error: "member_limit" };

  try {
  /*
    Finding or creating the account runs in the system context: a user is not
    owned by one clinic (the same person can work at two), and the RLS policy on
    `users` deliberately lets a clinic read only its own members. Authorisation
    for this happened above — the caller must be this clinic's owner.
    Membership and audit below stay tenant-scoped.
  */
  const { userId, wasExisting, needsInvite } = await withSystem(async (sc) => {
    const existing = await sc.query(
      `select id, password_hash from users where lower(email) = $1`,
      [d.email.toLowerCase()]
    );
    if (existing.rowCount) {
      const row = existing.rows[0] as { id: string; password_hash: string | null };
      /*
        An account with no password has never been used: either the invitation
        was never accepted, or this person was removed before they got round to
        it. Adding them again is adding them for the first time as far as they
        are concerned, so the name on the form replaces whatever was typed
        before, and an invitation goes out below.

        Once there is a password the account belongs to a person who has chosen
        their own name, and the same person can work at two clinics — so a
        second clinic typing their email must never rename them.
      */
      if (!row.password_hash) {
        await sc.query(`update users set full_name = $2 where id = $1`, [row.id, d.fullName]);
      }
      return { userId: row.id, wasExisting: true, needsInvite: !row.password_hash };
    }
    // password_hash stays null until the invitation is accepted.
    const u = await sc.query(
      `insert into users (email, full_name) values ($1, $2) returning id`,
      [d.email, d.fullName]
    );
    return { userId: u.rows[0].id as string, wasExisting: false, needsInvite: true };
  });

  return await inClinic(access, async (c) => {
    const dup = await c.query(
      `select id, active, is_owner, role, permissions from clinic_members where clinic_id = $1 and user_id = $2`,
      [access.clinicId, userId]
    );
    // Already an active member here: the form edited them, it did not add them.
    const alreadyHere = Boolean(dup.rows[0]?.active);
    /*
      And so the same rules as editing them. Typing the owner's address, or a
      senior colleague's, into the invite form would otherwise rewrite their
      job and their access from somebody who may not open either.
    */
    if (dup.rowCount && !access.isOwner) {
      const row = dup.rows[0] as { is_owner: boolean; role: string; permissions: Record<string, unknown> | null };
      if (row.is_owner) return { error: "forbidden" };
      if (alreadyHere && !withinReach(reach.granter, heldBy(row.permissions, row.role), reach.licensed)) {
        return { error: "beyond_reach" };
      }
    }
    let memberId: string;
    if (dup.rowCount) {
      memberId = dup.rows[0].id as string;
      /*
        Everything the form collected, not just the role — somebody adding a
        removed colleague back has just retyped their title, specialty and
        colour, and leaving the old ones in place is the same surprise as
        leaving the old name.
      */
      await c.query(
        `update clinic_members
            set active = true, role = $3, permissions = $4,
                title = $5, specialty = $6, color = coalesce($7, color),
                license_no = coalesce($8, license_no), syndicate_no = coalesce($9, syndicate_no)
          where id = $1 and clinic_id = $2`,
        [
          dup.rows[0].id,
          access.clinicId,
          d.role,
          JSON.stringify(permissions),
          d.title,
          d.specialty,
          d.color,
          d.licenseNo.trim() || null,
          d.syndicateNo.trim() || null,
        ]
      );
    } else {
      const ins = await c.query(
        `insert into clinic_members (clinic_id, user_id, role, title, specialty, color, permissions, license_no, syndicate_no)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         returning id`,
        [
          access.clinicId,
          userId,
          d.role,
          d.title,
          d.specialty,
          d.color,
          JSON.stringify(permissions),
          d.licenseNo.trim() || null,
          d.syndicateNo.trim() || null,
        ]
      );
      memberId = ins.rows[0].id as string;
    }
    if (d.pay) await applyPay(c, access.clinicId, memberId, d.pay);
    // Added back with a salary from before: their bill comes back with them.
    else if (dup.rowCount) await syncSalaryBill(c, access.clinicId, memberId);
    await audit(c, {
      clinicId: access.clinicId,
      userId: access.session.user.id,
      impersonatedBy: access.session.impersonatedBy,
      action: "staff.add",
      entity: "user",
      entityId: userId,
      detail: { role: d.role, email: d.email, pay: d.pay?.kind },
    });
    /*
      An email is owed whenever this gives somebody access — a first add, an add
      after being removed, an account that works at another clinic — and not when
      the form only edited a person who is already here. Which email is about the
      account having a password, not about the row being new: see emailMemberAccess.
    */
    const { emailed, inviteUrl } =
      needsInvite || !alreadyHere
        ? await emailMemberAccess(c, access.clinicId, slug, userId, access.session.user.id)
        : { emailed: false, inviteUrl: undefined };

    revalidatePath(`/c/${slug}/settings/staff`);
    // The link goes back only when it could not be delivered, so the owner can
    // pass it on; on success it is never exposed in the UI.
    return {
      existing: wasExisting,
      existingAccount: !needsInvite,
      emailed,
      inviteUrl: emailed ? undefined : inviteUrl,
    };
  });
  } catch (e) {
    // Two invitations at once into the last seat: the 0118 trigger refused the second.
    if (isMemberLimitError(e)) return { error: "member_limit" };
    throw e;
  }
}

/**
 * Emails somebody who has just been given access to this clinic — added for the
 * first time, added back, or reactivated. Every one of those is news to them.
 *
 * An account with no password gets this clinic's invitation. An account with a
 * password — they work at another clinic, or had been removed from this one —
 * has nothing to accept, and used to hear nothing at all: they were simply in,
 * and found out only if somebody told them. They are told now, by this clinic,
 * by name, with a link that opens this clinic's workspace. In their own name and
 * language, not the form's: the account is theirs, and a second clinic typing
 * their email does not get to rename them.
 *
 * Returns whether the mail was accepted, and the invitation link so a caller can
 * hand it over when it was not.
 */
async function emailMemberAccess(
  c: PoolClient,
  clinicId: string,
  slug: string,
  userId: string,
  createdBy: string
): Promise<{ emailed: boolean; inviteUrl?: string }> {
  const u = await withSystem(async (sc) => {
    const r = await sc.query(
      `select email, full_name, locale, password_hash is not null as has_password
         from users where id = $1`,
      [userId]
    );
    return r.rows[0] as { email: string; full_name: string; locale: string; has_password: boolean };
  });
  const clinic = await clinicEmailContext(c, clinicId);

  if (!u.has_password) {
    const raw = await withSystem((sc) =>
      createAuthToken(sc, { userId, clinicId, purpose: "invite", createdBy })
    );
    const inviteUrl = `${appUrl()}/invite/${raw}`;
    const sent = await sendEmail({
      to: u.email,
      ...renderEmail({
        type: "invitation",
        locale: clinic.locale,
        name: u.full_name,
        clinic: clinic.name,
        url: inviteUrl,
        logoUrl: clinic.logoUrl,
      }),
    });
    if (!sent.ok && !sent.skipped) console.error("[invite email]", sent.error);
    return { emailed: sent.ok, inviteUrl };
  }

  const sent = await sendEmail({
    to: u.email,
    ...renderEmail({
      type: "added-to-clinic",
      locale: u.locale === "en" ? "en" : "ar",
      name: u.full_name,
      clinic: clinic.name,
      url: `${appUrl()}/c/${slug}`,
      email: u.email,
      logoUrl: clinic.logoUrl,
    }),
  });
  if (!sent.ok && !sent.skipped) console.error("[added email]", sent.error);
  return { emailed: sent.ok };
}

/**
 * Display name and language for an invitation. A newly invited person has no
 * stored language preference yet, so the clinic's default decides which of the
 * four templates they receive.
 */
async function clinicEmailContext(
  c: PoolClient,
  clinicId: string
): Promise<{ name: string; locale: "en" | "ar"; logoUrl: string | null }> {
  const r = await c.query(
    `select coalesce(name_ar, name) as n, default_locale, slug, logo_path, ${whiteLabelSql("clinics")} as white_label
       from clinics where id = $1`,
    [clinicId]
  );
  const row = r.rows[0];
  return {
    name: (row?.n as string) ?? "Clinicti",
    locale: row?.default_locale === "en" ? "en" : "ar",
    // Clinic Pro's invitations carry the clinic's own logo (lib/white-label).
    logoUrl: row?.white_label && row?.logo_path ? `${appUrl()}/api/public/clinic-logo/${row.slug}` : null,
  };
}

export async function updateMemberAction(
  slug: string,
  memberId: string,
  patch: {
    /** Changes `users.full_name` — see the guard below for whose name this is. */
    fullName?: string;
    role?: string;
    title?: string;
    specialty?: string;
    color?: string;
    active?: boolean;
    reminderMinutes?: number;
    /** This person's standing meeting room, used by services held online. */
    meetingUrl?: string;
    /** Licence to practise and syndicate number, as printed on prescriptions. */
    licenseNo?: string;
    syndicateNo?: string;
    /**
     * What this doctor earns of what they bill. `null` clears the arrangement,
     * which is not the same as setting it to 0. Owner-only — see the guard.
     */
    commissionPercent?: number | null;
    /**
     * How this doctor shares a treatment's costs — materials, lab: off the
     * price before their percentage, or off their share. Owner-only, like the
     * percentage it qualifies.
     */
    costsRule?: "shared" | "doctor";
    /**
     * The whole deal — a percentage, a salary, on call, or none (0086). Clears
     * whichever the member had before. Owner-only, like the percentage.
     */
    pay?: Pay;
    access?: { level: "full" | "custom"; caps: string[] };
    workingHours?: Record<string, [string, string][]> | null;
  }
): Promise<{ error?: string }> {
  const access = await requireClinic(slug);
  if (!can(access, "settings.staff")) return { error: "forbidden" };
  /*
    An empty map means the clinic's hours and stays that; anything else is held
    to the same rules as the doctor's own page. A row that fails was typed wrong
    in this same form, so saying so is more useful than saving a range that
    offers nobody a slot.
  */
  let workingHours = patch.workingHours;
  if (workingHours && Object.keys(workingHours).length === 0) workingHours = null;
  if (workingHours) {
    workingHours = parseWeeklyHours(workingHours);
    if (!workingHours) return { error: "invalid_hours" };
  }

  // Whose sessions to end once this commits, if it takes their last way in.
  const after = { revoke: null as string | null };
  const result = await inClinic(access, async (c): Promise<{ error?: string }> => {
    const target = (
      await c.query(
        `select cm.is_owner, cm.user_id, cm.active, cm.role, cm.permissions, u.full_name
           from clinic_members cm join users u on u.id = cm.user_id
          where cm.id = $1 and cm.clinic_id = $2`,
        [memberId, access.clinicId]
      )
    ).rows[0] as
      | {
          is_owner: boolean;
          user_id: string;
          active: boolean;
          role: string;
          permissions: Record<string, unknown> | null;
          full_name: string;
        }
      | undefined;
    if (!target) return { error: "not_found" };

    /*
      Two rules that only exist server-side, because the screen that enforces
      them is not the only way to reach this action.

      An owner's membership is editable only by an owner. `settings.staff` can
      be delegated, and a delegated staff manager who could deactivate the owner
      or strip their access would own the clinic in every way that matters.

      And nobody edits their own access. Not because self-promotion is the
      danger — an owner already has everything — but because the mistake it
      prevents is real: a delegated manager quietly removing their own last
      capability, or an owner locking themselves out of the screen they need to
      undo it. Titles, colours and hours are still their own to change.

      Their own *job* is the exception, and only for whoever owns the clinic.
      The job is not an access set — the nav renders from capabilities and never
      reads it — so changing it locks nobody out of anything, and a clinic is
      provisioned with its owner filed as "other" because the form that created
      them never asked. That left the commonest case on this platform, a
      dentist who owns the practice, unable to be booked or given hours by the
      only person who could fix it. A delegated manager still cannot: making
      yourself a doctor puts you on the clinic's public booking page, which is
      a promotion however it is spelled.
    */
    if (target.is_owner && !access.isOwner) return { error: "forbidden" };
    const isSelf = memberId === access.memberId;
    if (isSelf && (patch.access !== undefined || patch.active === false)) {
      return { error: "forbidden_self" };
    }
    if (isSelf && patch.role !== undefined && !access.isOwner) {
      return { error: "forbidden_self" };
    }

    /*
      A third: somebody who holds more than the person editing is the owner's
      to change. Their access, and whether they work here at all. Titles,
      colours and hours stay anybody's with the staff screen. See `withinReach`.
    */
    const reach = reachOf(access);
    const before = heldBy(target.permissions, target.role);
    if (
      (patch.access !== undefined || patch.active !== undefined) &&
      !withinReach(reach.granter, before, reach.licensed)
    ) {
      return { error: "beyond_reach" };
    }

    /*
      Renaming, and the one rule that makes it safe.

      The name is on `users`, not on the membership, and a `users` row can be
      shared: the same person may work at two clinics on this platform, and both
      see the same `full_name`. So letting any staff manager rewrite it would let
      clinic A change what clinic B calls its own doctor — a genuine cross-tenant
      write, on a field that ends up on consultation notes and signed documents.

      The rule is therefore: you may rename anyone whose account exists only in
      your clinic, and you may always rename yourself. Somebody who works in two
      places changes their own name from their account page, where they are the
      only one who can. That covers what this is actually for — the typo in a
      colleague's name that was previously permanent — and refuses the one case
      that is not ours to decide.

      Checked before any write, so a refusal never lands half a save.
    */
    const wantsName = patch.fullName !== undefined;
    const newName = wantsName
      ? patch.fullName!.replace(/\s+/g, " ").trim().slice(0, 80)
      : null;
    if (wantsName) {
      if ((newName as string).length < 2) return { error: "invalid_name" };
      if (!isSelf && newName !== target.full_name) {
        /*
          System connection: RLS on `clinic_members` hides rows belonging to
          other clinics, which is exactly the set this needs to count. Under
          `inClinic` the query would return nothing and the guard would pass for
          everybody — silently, which is the worst way for a guard to fail.
        */
        const shared = await withSystem((sc) =>
          sc.query(`select 1 from clinic_members where user_id = $1 and clinic_id <> $2 limit 1`, [
            target.user_id,
            access.clinicId,
          ])
        );
        if (shared.rowCount) return { error: "name_shared" };
      }
    }

    /*
      The deal, checked before anything is written so a refusal never lands half
      a save. A share and a per-visit fee are paid on a doctor's own work, so
      they need the role the member will have once this save lands.
    */
    let pay: Pay | null = null;
    if (patch.pay !== undefined) {
      if (!access.isOwner) return { error: "forbidden" };
      const parsedPay = paySchema.safeParse(patch.pay);
      if (!parsedPay.success) return { error: "invalid" };
      if (!payFitsRole(parsedPay.data, patch.role ?? target.role)) return { error: "invalid" };
      pay = parsedPay.data;
    }

    const sets: string[] = [];
    const vals: unknown[] = [memberId, access.clinicId];
    const push = (col: string, v: unknown) => {
      vals.push(v);
      sets.push(`${col} = $${vals.length}`);
    };
    if (patch.role && (["doctor", "receptionist", "other"] as string[]).includes(patch.role))
      push("role", patch.role);
    if (patch.title !== undefined) push("title", patch.title.slice(0, 60));
    if (patch.specialty !== undefined) push("specialty", patch.specialty.slice(0, 60));
    // Blank clears; whatever the issuing body printed is kept as typed.
    if (patch.licenseNo !== undefined) push("license_no", patch.licenseNo.trim().slice(0, 40) || null);
    if (patch.syndicateNo !== undefined) push("syndicate_no", patch.syndicateNo.trim().slice(0, 40) || null);
    if (patch.color && /^#[0-9a-fA-F]{6}$/.test(patch.color)) push("color", patch.color);
    if (patch.active !== undefined) push("active", patch.active);
    if (patch.reminderMinutes !== undefined && patch.reminderMinutes >= 0)
      push("reminder_minutes", Math.min(patch.reminderMinutes, 1440));
    if (patch.meetingUrl !== undefined) {
      /*
        Stored only if it is a real http(s) URL, because this one goes out to a
        customer — in a WhatsApp message and in a calendar invite — and a
        `javascript:` or `data:` link reaching either would be ours to answer
        for. Blank clears it.
      */
      const raw = patch.meetingUrl.trim().slice(0, 500);
      const ok = raw === "" || /^https?:\/\/\S+$/i.test(raw);
      if (!ok) return { error: "bad_meeting_url" };
      push("meeting_url", raw || null);
    }
    if (patch.commissionPercent !== undefined) {
      /*
        What the clinic pays a doctor is the owner's business and nobody else's.
        `settings.staff` is grantable, so the delegated manager who may fix a
        colleague's title may not set or change their pay — and since the screen
        is not the only way to reach this action, the rule lives here rather
        than only in the markup.

        Null clears the arrangement. 0 is an arrangement worth nothing, and the
        two are stored differently on purpose.
      */
      if (!access.isOwner) return { error: "forbidden" };
      const v = patch.commissionPercent;
      if (v === null) push("commission_percent", null);
      else if (Number.isFinite(v) && v >= 0 && v <= 100) push("commission_percent", v);
      else return { error: "invalid_commission" };
    }
    if (patch.costsRule !== undefined) {
      // Part of the same deal as the percentage, so the owner's alone.
      if (!access.isOwner) return { error: "forbidden" };
      if (patch.costsRule !== "shared" && patch.costsRule !== "doctor") return { error: "invalid" };
      push("costs_rule", patch.costsRule);
    }
    if (patch.access !== undefined) {
      /*
        Rebuilt from the capability list rather than stored as sent. A client
        can put anything in that array; only names this build knows about are
        allowed to become permissions, and the dependency rules are applied
        again here so a section cannot be hidden while its actions stay ticked.
      */
      const caps = capabilitiesFor(
        patch.access.caps.filter((c): c is Capability =>
          (CAPABILITIES as readonly string[]).includes(c)
        )
      );
      // And no more than the person saving it holds themselves.
      const fitted = fitGrant(
        reach.granter,
        { level: patch.access.level === "full" ? "full" : "custom", caps },
        before.caps,
        reach.licensed
      );
      if (!fitted) return { error: "beyond_reach" };
      push("permissions", JSON.stringify(toAccessSetting(fitted.level, fitted.caps)));
    }
    if (workingHours !== undefined)
      push("working_hours", workingHours ? JSON.stringify(workingHours) : null);
    const renaming = newName !== null && newName !== target.full_name;
    if (!sets.length && !renaming && !pay) return {};
    if (sets.length) {
      const r = await c.query(
        `update clinic_members set ${sets.join(", ")} where id = $1 and clinic_id = $2`,
        vals
      );
      if (!r.rowCount) return { error: "not_found" };
    }
    /*
      Also a system connection. `users_access` lets a row write only itself
      (`with check (id = app_user_id())`), so a clinic-scoped connection can read
      a colleague's name and not change it. Authorisation for this happened
      above — the caller holds `settings.staff`, and the account is theirs alone.
    */
    if (renaming) {
      await withSystem((sc) =>
        sc.query(`update users set full_name = $2 where id = $1`, [target.user_id, newName])
      );
    }
    /*
      The salary's repeating bill follows the deal, the name on it, and whether
      the member is still here — removed, it stops; added back, it resumes.
    */
    if (pay) await applyPay(c, access.clinicId, memberId, pay);
    else if (renaming || patch.active !== undefined) await syncSalaryBill(c, access.clinicId, memberId);
    await audit(c, {
      clinicId: access.clinicId,
      userId: access.session.user.id,
      impersonatedBy: access.session.impersonatedBy,
      action: "staff.update",
      entity: "clinic_member",
      entityId: memberId,
      // Both names when it is a rename: a document signed last month says one
      // and the account now says another, and this row is what reconciles them.
      detail: renaming
        ? { fields: Object.keys(patch), name: { from: target.full_name, to: newName } }
        : { fields: Object.keys(patch) },
    });
    // Reactivating is adding them back, and they hear about it the same way.
    if (patch.active === true && !target.active) {
      await emailMemberAccess(c, access.clinicId, slug, target.user_id, access.session.user.id);
    }
    if (patch.active === false && target.active) after.revoke = target.user_id;
    revalidatePath(`/c/${slug}/settings/staff`);
    return {};
  });
  if (!result.error && after.revoke) await revokeSessionsIfNoAccess(after.revoke);
  return result;
}

/**
 * Delete somebody added by mistake (Yamen, 2026-11-20: the staff list kept
 * "people that I entered by fault", greyed out, with no way to get rid of
 * them).
 *
 * Only somebody who left nothing in the clinic's records — see
 * memberHistorySql. Anybody who saw a patient, earned a share or was paid is
 * named on those rows; they stay removed instead, out of the way under
 * Removed. Never the owner, never yourself. Their account is not touched: it
 * may work at another clinic, and an invitation never accepted simply stops
 * leading anywhere.
 */
export async function deleteMemberAction(slug: string, memberId: string): Promise<{ error?: string }> {
  const access = await requireClinic(slug);
  if (!can(access, "settings.staff")) return { error: "forbidden" };
  if (!z.string().uuid().safeParse(memberId).success) return { error: "not_found" };
  if (memberId === access.memberId) return { error: "forbidden_self" };

  const after = { revoke: null as string | null };
  const result = await inClinic(access, async (c): Promise<{ error?: string }> => {
    const target = (
      await c.query(
        `select cm.is_owner, cm.user_id, cm.salary_schedule_id, cm.role, cm.permissions, u.full_name, u.email, ${memberHistorySql("cm")} as has_history
           from clinic_members cm join users u on u.id = cm.user_id
          where cm.id = $1 and cm.clinic_id = $2
          for update of cm`,
        [memberId, access.clinicId]
      )
    ).rows[0] as
      | {
          is_owner: boolean;
          user_id: string;
          salary_schedule_id: string | null;
          role: string;
          permissions: Record<string, unknown> | null;
          full_name: string;
          email: string;
          has_history: boolean;
        }
      | undefined;
    if (!target) return { error: "not_found" };
    if (target.is_owner) return { error: "forbidden" };
    // Nor somebody who holds more than the person removing them (`withinReach`).
    const reach = reachOf(access);
    if (!withinReach(reach.granter, heldBy(target.permissions, target.role), reach.licensed)) {
      return { error: "beyond_reach" };
    }
    if (target.has_history) return { error: "has_history" };

    // A salary set for them stops; what it already recorded stays in Expenses.
    if (target.salary_schedule_id) {
      await c.query(`update expense_schedules set active = false where id = $1 and clinic_id = $2`, [target.salary_schedule_id, access.clinicId]);
    }
    await c.query(`delete from clinic_members where id = $1 and clinic_id = $2`, [memberId, access.clinicId]);
    await audit(c, {
      clinicId: access.clinicId,
      userId: access.session.user.id,
      impersonatedBy: access.session.impersonatedBy,
      action: "staff.delete",
      entity: "clinic_member",
      entityId: memberId,
      detail: { name: target.full_name, email: target.email },
    });
    after.revoke = target.user_id;
    revalidatePath(`/c/${slug}/settings/staff`);
    return {};
  });
  if (!result.error && after.revoke) await revokeSessionsIfNoAccess(after.revoke);
  return result;
}
