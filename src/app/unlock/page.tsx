import { redirect } from "next/navigation";
import { getSession, safeNextPath } from "@/lib/auth";
import { withSystem } from "@/lib/db";
import { getDict } from "@/lib/i18n";
import { maskEmail } from "@/lib/mfa";
import { BrandMark } from "@/components/brand-mark";
import { SignOutForm } from "@/components/sign-out-form";
import { UnlockPanel } from "./unlock-panel";

export const dynamic = "force-dynamic";

/**
 * The lock screen for a fresh page load (migration 0133).
 *
 * An open page shows its own lock screen over itself (components/idle-lock).
 * This is where a HIPAA-mode clinic sends a page opened, or reloaded, while
 * the session is locked. Unlocking returns to the page that was asked for.
 */
export default async function UnlockPage({ searchParams }: { searchParams: Promise<{ next?: string }> }) {
  const sp = await searchParams;
  const wanted = safeNextPath(sp.next);
  const next = wanted && !wanted.startsWith("/unlock") ? wanted : "/";
  const s = await getSession();
  if (!s) redirect(`/login?next=${encodeURIComponent(next)}`);
  const me = await withSystem(async (c) => {
    const r = await c.query<{ has_pin: boolean; has_password: boolean }>(
      `select kiosk_pin_hash is not null as has_pin, password_hash is not null as has_password
         from users where id = $1`,
      [s.user.id]
    );
    return r.rows[0];
  });
  const t = await getDict();
  return (
    <main className="surface-night flex min-h-dvh flex-col items-center justify-center gap-8 p-6">
      <BrandMark size={56} />
      <div className="grid w-full max-w-[400px] gap-4 rounded-modal border border-line bg-surface p-6 shadow-modal">
        <div className="text-center">
          <h1 className="font-display text-xl font-semibold text-ink-900">{t.lock.title}</h1>
          <p className="mt-1 text-sm font-medium text-ink-700">{s.user.fullName}</p>
          <p className="mt-1 text-[0.8125rem] text-ink-500">{t.lock.subNow}</p>
        </div>
        <UnlockPanel
          next={next}
          hasPin={!!me?.has_pin}
          hasPassword={!!me?.has_password}
          sentTo={maskEmail(s.user.email)}
        />
      </div>
      <SignOutForm>
        <button type="submit" className="text-sm text-white/60 underline underline-offset-4 hover:text-white">
          {t.lock.switchUser}
        </button>
      </SignOutForm>
    </main>
  );
}
