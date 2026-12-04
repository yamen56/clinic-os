"use client";

import { UnlockForm } from "@/components/unlock-form";
import { LOCK_CHANNEL } from "@/components/idle-lock";

/** The form on /unlock: on success, every other tab is told, then back to the page asked for. */
export function UnlockPanel({
  next,
  hasPin,
  hasPassword,
  sentTo,
}: {
  next: string;
  hasPin: boolean;
  hasPassword: boolean;
  sentTo: string;
}) {
  return (
    <UnlockForm
      hasPin={hasPin}
      hasPassword={hasPassword}
      sentTo={sentTo}
      onUnlocked={() => {
        try {
          const ch = new BroadcastChannel(LOCK_CHANNEL);
          ch.postMessage("unlock");
          ch.close();
        } catch {}
        window.location.replace(next);
      }}
    />
  );
}
