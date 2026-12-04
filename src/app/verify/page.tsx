import { redirect } from "next/navigation";
import { getSession, safeNextPath } from "@/lib/auth";
import { getDict } from "@/lib/i18n";
import { maskEmail, secondStepNeeded } from "@/lib/mfa";
import { BrandMark } from "@/components/brand-mark";
import { SignOutForm } from "@/components/sign-out-form";
import { VerifyForm } from "./verify-form";

export const dynamic = "force-dynamic";

/**
 * The emailed second step (lib/mfa.ts).
 *
 * A HIPAA-mode clinic, or the agency panel in production, sends a session here
 * until it has proved the mailbox. The code is sent by the form once it is on
 * screen, never by this render: a page that emailed on GET would send a code to
 * every link previewer and prefetch that touched it.
 */
export default async function VerifyPage({
  searchParams,
}: {
  searchParams: Promise<{ next?: string }>;
}) {
  const sp = await searchParams;
  const wanted = safeNextPath(sp.next);
  const next = wanted && !wanted.startsWith("/verify") ? wanted : "/";
  const s = await getSession();
  if (!s) redirect(`/login?next=${encodeURIComponent(next)}`);
  if (s.mfaAt) redirect(next);
  /*
    A session that never owed the code goes straight on. Someone signed out on
    this page signs back in with next=/verify, and staff at an ordinary clinic
    must never be asked for a code they do not need.
  */
  if (!(await secondStepNeeded(s.user.id, s.user.isSuperAdmin))) redirect(next);
  const t = await getDict();
  return (
    <main className="surface-night flex min-h-dvh flex-col items-center justify-center gap-8 p-6">
      <BrandMark size={64} />
      <VerifyForm next={next} sentTo={maskEmail(s.user.email)} />
      <SignOutForm>
        <button
          type="submit"
          className="text-sm text-white/60 underline underline-offset-4 hover:text-white"
        >
          {t.auth.verify.signOut}
        </button>
      </SignOutForm>
    </main>
  );
}
