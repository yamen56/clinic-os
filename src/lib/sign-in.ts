import { createSession, setSessionCookie } from "./auth";
import { deviceTrusted, secondStepNeeded } from "./mfa";

/*
  The end of every sign-in: password, Google, Apple, and an accepted invitation.

  They all do two things the same way, so they share this:
  - Open the session. It starts verified (`mfa_at` set) when this browser is
    one the person trusted, or when the sign-in itself proved the mailbox, as an
    invitation link does.
  - Decide where to go. An unverified session belonging to someone who needs
    the second step goes to /verify first, with the real destination as `next`.
    Without that, a HIPAA-mode clinic would bounce them there anyway, a page
    later.
*/

export async function startSignedInSession(
  userId: string,
  opts: { mailboxProved?: boolean } = {}
): Promise<{ verified: boolean }> {
  const verified = Boolean(opts.mailboxProved) || (await deviceTrusted(userId));
  const token = await createSession(userId, { mfaAt: verified ? new Date() : null });
  await setSessionCookie(token);
  return { verified };
}

/** `to`, or /verify in front of it when this sign-in still owes the emailed code. */
export async function throughSecondStep(
  user: { id: string; isSuperAdmin: boolean },
  verified: boolean,
  to: string
): Promise<string> {
  if (verified) return to;
  if (!(await secondStepNeeded(user.id, user.isSuperAdmin))) return to;
  return `/verify?next=${encodeURIComponent(to)}`;
}
