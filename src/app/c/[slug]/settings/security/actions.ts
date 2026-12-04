"use server";

import { revalidatePath } from "next/cache";
import { can, passwordMatchesUser, requireClinic } from "@/lib/auth";
import { inClinic } from "@/lib/clinic-api";
import { audit } from "@/lib/audit";
import { notifyUser } from "@/lib/notify";
import { emailConfigured } from "@/lib/email";
import { auditSignIn } from "@/lib/auth-throttle";
import { sendSessionCode, verifySessionCode, type SendCodeResult } from "@/lib/mfa";

/*
  Turning HIPAA mode on and off (Settings → Security).

  - On: needs a code emailed to the owner. It proves email reaches this clinic
    before everyone's sign-in depends on it.
  - Off: needs the person's password again, or an emailed code if they sign in
    only with Google or Apple. Every other owner is told. Turning it off is the
    switch someone who took over an account would most want to throw quietly.
  - In production, both directions are refused without email configured.
    Turning it on would lock the clinic out. Turning it off there is the
    agency's job, from /admin, where it is audited.
*/

type Fail = { ok: false; error: string; attemptsLeft?: number };

function emailReady(): boolean {
  return emailConfigured() || process.env.NODE_ENV !== "production";
}

/** Sends the signed-in person a code for this page. */
export async function sendSecurityCodeAction(slug: string): Promise<SendCodeResult | Fail> {
  const access = await requireClinic(slug);
  if (!can(access, "settings.security")) return { ok: false, error: "forbidden" };
  if (!emailReady()) return { ok: false, error: "no_email" };
  return sendSessionCode(access.session, { resend: false });
}

export async function setHipaaModeAction(
  slug: string,
  on: boolean,
  proof: { code?: string; password?: string }
): Promise<{ ok: true } | Fail> {
  const access = await requireClinic(slug);
  if (!can(access, "settings.security")) return { ok: false, error: "forbidden" };
  if (!emailReady()) return { ok: false, error: "no_email" };
  const userId = access.session.user.id;

  if (!on && proof.password !== undefined) {
    if (!(await passwordMatchesUser(userId, proof.password))) {
      await auditSignIn("auth.reauth.failed", userId, { for: "hipaa_mode.off" });
      return { ok: false, error: "password" };
    }
  } else {
    const r = await verifySessionCode(access.session, String(proof.code ?? "").replace(/\D/g, ""), {
      trust: false,
    });
    if (!r.ok) return { ok: false, error: r.error, attemptsLeft: r.attemptsLeft };
  }

  await inClinic(access, async (c) => {
    const changed = await c.query(
      `update clinics set hipaa_mode = $2, hipaa_mode_at = now(), hipaa_mode_by = $3
        where id = $1 and hipaa_mode is distinct from $2`,
      [access.clinicId, on, userId]
    );
    if (!changed.rowCount) return;
    await audit(c, {
      clinicId: access.clinicId,
      userId,
      impersonatedBy: access.session.impersonatedBy,
      action: on ? "clinic.hipaa_mode.on" : "clinic.hipaa_mode.off",
      entity: "clinic",
      entityId: access.clinicId,
    });
    /*
      The AI receptionist reads patients' WhatsApp messages through Anthropic,
      and the clinic has no agreement with Anthropic: HIPAA mode switches it
      off, and the AI page will not switch it back on while the mode stays.
    */
    if (on) {
      const ai = await c.query(`update ai_agents set enabled = false where clinic_id = $1 and enabled`, [access.clinicId]);
      if (ai.rowCount)
        await audit(c, {
          clinicId: access.clinicId,
          userId,
          impersonatedBy: access.session.impersonatedBy,
          action: "ai.settings.update",
          entity: "ai_agent",
          entityId: access.clinicId,
          detail: { enabled: false, by: "hipaa_mode" },
        });
    }
    const owners = await c.query<{ user_id: string; locale: string | null }>(
      `select cm.user_id, u.locale
         from clinic_members cm join users u on u.id = cm.user_id
        where cm.clinic_id = $1 and cm.is_owner and cm.active and cm.user_id <> $2`,
      [access.clinicId, userId]
    );
    const who = access.session.impersonatedBy ? "Clinicti support" : access.session.user.fullName;
    for (const o of owners.rows) {
      const ar = o.locale !== "en";
      await notifyUser(c, o.user_id, {
        clinicId: access.clinicId,
        kind: "security_alert",
        title: ar
          ? `${who} ${on ? "شغّل" : "أوقف"} وضع HIPAA`
          : `${who} turned HIPAA mode ${on ? "on" : "off"}`,
        body: ar
          ? on
            ? "سيُطلب من كل من يسجّل الدخول إلى العيادة رمز يصله بالبريد."
            : "لم يعد تسجيل الدخول إلى العيادة يتطلب رمزاً بالبريد. إذا لم تكن تتوقع هذا، أعد تشغيله وغيّر كلمة المرور."
          : on
            ? "Everyone signing in to the clinic will be asked for an emailed code."
            : "Signing in to the clinic no longer needs an emailed code. If you didn't expect this, turn it back on and change your password.",
        url: `/c/${slug}/settings/security`,
      });
    }
  });
  revalidatePath(`/c/${slug}/settings/security`);
  return { ok: true };
}

/** How long a screen may sit unused before it locks, in HIPAA mode (migration 0133). */
export async function setIdleLockMinutesAction(slug: string, minutes: number): Promise<{ ok: true } | Fail> {
  const access = await requireClinic(slug);
  if (!can(access, "settings.security")) return { ok: false, error: "forbidden" };
  if (![5, 10, 15, 30, 60].includes(minutes)) return { ok: false, error: "failed" };
  await inClinic(access, async (c) => {
    const r = await c.query(
      `update clinics set idle_lock_minutes = $2 where id = $1 and idle_lock_minutes <> $2`,
      [access.clinicId, minutes]
    );
    if (!r.rowCount) return;
    await audit(c, {
      clinicId: access.clinicId,
      userId: access.session.user.id,
      impersonatedBy: access.session.impersonatedBy,
      action: "clinic.idle_lock.set",
      entity: "clinic",
      entityId: access.clinicId,
      detail: { minutes },
    });
  });
  // The lock screen takes its minutes from the clinic layout.
  revalidatePath(`/c/${slug}`, "layout");
  return { ok: true };
}
