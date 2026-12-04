import { redirect } from "next/navigation";
import { getSession, landingPathFor, safeNextPath } from "@/lib/auth";
import { landingPathIn } from "@/lib/permissions";
import { LoginForm } from "./login-form";
import { LanguageToggle } from "@/components/language-toggle";
import { BrandMark } from "@/components/brand-mark";
import { googleConfigured } from "@/lib/google-oauth";
import { appleConfigured } from "@/lib/apple-oauth";
import { throughSecondStep } from "@/lib/sign-in";

/**
 * Auth is the one working-adjacent screen on the night surface — the brand
 * moment before the daylight-white product takes over.
 */
export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<{ next?: string; error?: string; out?: string }>;
}) {
  const sp = await searchParams;
  const next = safeNextPath(sp.next);
  const s = await getSession();
  if (s) {
    /*
      Where the sign-in action sends them, for the same reason (see
      login/actions.ts): setting the session cookie re-renders this page, and
      this redirect used to win the race to the form's own — landing a member
      whose dashboard was taken away on /c/<slug> and bouncing them from there.
    */
    const only = s.memberships.length === 1 && !s.user.isSuperAdmin ? s.memberships[0] : null;
    const to =
      next ??
      (only
        ? landingPathIn(only.clinicSlug, only.caps)
        : landingPathFor({
            isSuperAdmin: s.user.isSuperAdmin,
            clinicSlugs: s.memberships.map((m) => m.clinicSlug),
          }));
    /*
      And through /verify when the session still owes the emailed code
      (migration 0132). The action already answers with /verify, but this
      re-render lands first, so without it the person reached the clinic
      picker as if the code had been typed.
    */
    redirect(await throughSecondStep({ id: s.user.id, isSuperAdmin: s.user.isSuperAdmin }, !!s.mfaAt, to));
  }
  return (
    <main className="surface-night flex min-h-dvh flex-col">
      <div className="flex justify-end p-4">
        {/* A frosted plate under it: on a phone it sits over one of the light corner shapes. */}
        <div className="rounded-full bg-black/70 backdrop-blur-md">
          <LanguageToggle onDark />
        </div>
      </div>
      <div className="flex flex-1 flex-col items-center justify-center gap-8 p-6">
        <BrandMark size={72} />
        <LoginForm
          next={next ?? undefined}
          google={googleConfigured()}
          apple={appleConfigured()}
          oauthError={sp.error}
          signedOut={sp.out === "1"}
        />
      </div>
      {/* On a dark plate, because on a phone the corner shapes reach under it. */}
      <footer className="mx-auto mb-6 flex w-fit items-center justify-center gap-3 rounded-full bg-black/75 px-3 py-1 text-center text-xs text-white/60 backdrop-blur-md">
        <a
          href="https://clinicti.app"
          className="no-underline transition-colors hover:text-white/70"
        >
          Clinicti
        </a>
        <a
          href="https://terms.clinicti.app"
          target="_blank"
          rel="noopener noreferrer"
          className="no-underline transition-colors hover:text-white/70"
        >
          Terms
        </a>
        <a
          href="https://privacy.clinicti.app"
          target="_blank"
          rel="noopener noreferrer"
          className="no-underline transition-colors hover:text-white/70"
        >
          Privacy
        </a>
      </footer>
    </main>
  );
}
