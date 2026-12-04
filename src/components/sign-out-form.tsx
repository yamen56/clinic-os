"use client";

import { useTransition, type ReactNode } from "react";
import { logoutAction } from "@/app/login/actions";
import { clearAutosaveQueue, flushAllAutosaves } from "@/lib/use-autosave";

/** How long sign-out waits for edits still on their way; the rest is lost, not left. */
const FLUSH_CAP_MS = 4000;

/**
 * Sign out without leaving patient details behind.
 *
 * Whatever was typed and not yet confirmed is sent first, while the session
 * still exists to send it. Then the browser's queue of unconfirmed edits is
 * emptied: on a shared desk PC it would otherwise sit in storage, holding a
 * patient's phone or a visit's diagnosis, for whoever signs in next.
 *
 * `action` stays on the form for a click that lands before the page has
 * hydrated: the browser then posts the server action itself, and the sign-in
 * page empties the queue on arrival (`/login?out=1`). Once hydrated, the
 * handler below prevents that and does the flush first — React skips a form's
 * action when its onSubmit has called preventDefault.
 */
export function SignOutForm({ children, className }: { children: ReactNode; className?: string }) {
  const [pending, start] = useTransition();
  return (
    <form
      className={className}
      action={logoutAction}
      onSubmit={(e) => {
        e.preventDefault();
        if (pending) return;
        start(async () => {
          await Promise.race([
            flushAllAutosaves(),
            new Promise((r) => setTimeout(r, FLUSH_CAP_MS)),
          ]);
          clearAutosaveQueue();
          await logoutAction();
        });
      }}
    >
      {children}
    </form>
  );
}
