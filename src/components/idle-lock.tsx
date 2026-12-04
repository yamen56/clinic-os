"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import { useI18n } from "@/lib/i18n/client";
import { BrandMark } from "@/components/brand-mark";
import { UnlockForm } from "@/components/unlock-form";
import { pauseRealtime } from "@/lib/use-realtime";
import {
  clearAutosaveQueue,
  flushAllAutosaves,
  hasUnsavedWork,
  pauseAutosaveRetries,
  retryOrphanedAutosaves,
} from "@/lib/use-autosave";
import { logoutAction } from "@/app/login/actions";
import { LOCK_NOW_EVENT } from "@/lib/clinic-security";

/** Every tab of this browser hears a lock or an unlock on this channel. */
export const LOCK_CHANNEL = "cos-lock";
/** Shared by the tabs, so a screen in use in one keeps the others open. */
const ACTIVITY_KEY = "cos-lock:activity";
const HEARTBEAT_KEY = "cos-lock:heartbeat";
const HEARTBEAT_EVERY_MS = 60_000;
const TICK_MS = 15_000;
/** How long locking waits for edits on their way; the rest is kept for after unlock. */
const FLUSH_CAP_MS = 4_000;
const ACTIVITY_EVENTS = ["pointerdown", "pointermove", "keydown", "wheel", "touchstart"] as const;

const readNum = (k: string): number => {
  try {
    return Number(localStorage.getItem(k)) || 0;
  } catch {
    return 0;
  }
};
const writeNum = (k: string, v: number): void => {
  try {
    localStorage.setItem(k, String(v));
  } catch {}
};

/**
 * The lock screen of a HIPAA-mode clinic (migration 0133).
 *
 * After the clinic's minutes without a touch, click, key or scroll, an opaque
 * modal dialog covers the page. Everything behind it is inert but still there,
 * so a half-written visit record is exactly as it was after unlock. The page
 * is not reloaded.
 *
 * - Every tab locks and unlocks together (BroadcastChannel). Activity in any
 *   tab keeps them all open (localStorage).
 * - A heartbeat, at most one a minute across tabs and only after real use,
 *   tells the server the screen is in use. The server locks on its own two
 *   minutes after the browser should have, so a tab whose timers were frozen
 *   still can't be used without unlocking.
 * - A laptop that slept through its lock is caught by the check on waking
 *   (focus, visibilitychange, pageshow), and the first key pressed on waking
 *   doesn't count as use.
 * - While locked, event streams are closed and failed saves wait.
 *
 * "Switch user" signs out. It warns once if anything typed is still unsaved,
 * since it can't be sent while the screen is locked.
 */
export function IdleLock({
  slug,
  minutes,
  hasPin,
  hasPassword,
  sentTo,
  userName,
}: {
  slug: string;
  minutes: number;
  hasPin: boolean;
  hasPassword: boolean;
  sentTo: string;
  userName: string;
}) {
  const { t } = useI18n();
  const l = t.lock;
  const [locked, setLocked] = useState(false);
  /** Locked by the timer, rather than by hand, another tab or the server. */
  const [byTimer, setByTimer] = useState(true);
  const lockedRef = useRef(false);
  const [warned, setWarned] = useState(false);
  const [leaving, startLeaving] = useTransition();
  const dialog = useRef<HTMLDialogElement>(null);
  const releaseRef = useRef<() => void>(() => {});
  const savedTitle = useRef<string | null>(null);

  useEffect(() => {
    const limit = Math.max(1, minutes) * 60_000;
    const channel = typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel(LOCK_CHANNEL);
    let isLocked = false;
    let lastLocal = Date.now();
    let lastWritten = lastLocal;
    let lastBeat = 0;
    // Opening a page is using it.
    writeNum(ACTIVITY_KEY, lastLocal);

    const idleFor = (now: number) => now - Math.max(lastLocal, readNum(ACTIVITY_KEY));

    const engage = async (tell: boolean, timer = false) => {
      if (isLocked) return;
      isLocked = true;
      setByTimer(timer);
      lockedRef.current = true;
      setLocked(true);
      pauseRealtime(true);
      pauseAutosaveRetries(true);
      if (tell) channel?.postMessage("lock");
      await Promise.race([
        flushAllAutosaves().catch(() => {}),
        new Promise((r) => setTimeout(r, FLUSH_CAP_MS)),
      ]);
      // Unlocked while the edits were going out: telling the server now would lock it again behind the person.
      if (tell && isLocked) await fetch("/api/me/lock", { method: "POST", keepalive: true }).catch(() => {});
    };

    const release = (tell: boolean) => {
      if (!isLocked) return;
      isLocked = false;
      lockedRef.current = false;
      lastLocal = Date.now();
      lastWritten = lastLocal;
      writeNum(ACTIVITY_KEY, lastLocal);
      // Unlocking stamped the server already; no heartbeat needed for a minute.
      lastBeat = lastLocal;
      writeNum(HEARTBEAT_KEY, lastLocal);
      setLocked(false);
      setWarned(false);
      pauseRealtime(false);
      pauseAutosaveRetries(false);
      void flushAllAutosaves()
        .then(() => retryOrphanedAutosaves())
        .catch(() => {});
      if (tell) channel?.postMessage("unlock");
    };
    releaseRef.current = () => release(true);

    const beat = (now: number) => {
      if (now - lastBeat < HEARTBEAT_EVERY_MS) return;
      lastBeat = now;
      // Another tab already told the server this minute.
      if (now - readNum(HEARTBEAT_KEY) < HEARTBEAT_EVERY_MS) return;
      writeNum(HEARTBEAT_KEY, now);
      fetch(`/api/c/${encodeURIComponent(slug)}/activity`, { method: "POST" })
        .then((r) => {
          if (r.status === 423) void engage(true);
          else if (r.status === 401) window.location.replace("/login");
        })
        .catch(() => {});
    };

    const onActivity = () => {
      if (isLocked) return;
      const now = Date.now();
      // Checked before it counts, so the key that wakes a laptop doesn't keep it open.
      if (now - lastLocal >= limit && idleFor(now) >= limit) {
        void engage(true, true);
        return;
      }
      lastLocal = now;
      if (now - lastWritten > 5_000) {
        writeNum(ACTIVITY_KEY, now);
        lastWritten = now;
      }
      beat(now);
    };
    const check = () => {
      if (!isLocked && idleFor(Date.now()) >= limit) void engage(true, true);
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") check();
    };
    const onMessage = (e: MessageEvent) => {
      if (e.data === "lock") void engage(false);
      else if (e.data === "unlock") release(false);
    };
    const onLockNow = () => void engage(true);

    for (const ev of ACTIVITY_EVENTS) window.addEventListener(ev, onActivity, { passive: true, capture: true });
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", check);
    window.addEventListener("pageshow", check);
    window.addEventListener(LOCK_NOW_EVENT, onLockNow);
    channel?.addEventListener("message", onMessage);
    const tick = setInterval(check, TICK_MS);

    return () => {
      for (const ev of ACTIVITY_EVENTS) window.removeEventListener(ev, onActivity, { capture: true });
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", check);
      window.removeEventListener("pageshow", check);
      window.removeEventListener(LOCK_NOW_EVENT, onLockNow);
      channel?.removeEventListener("message", onMessage);
      channel?.close();
      clearInterval(tick);
      // Leaving the clinic must not leave the globals paused.
      pauseRealtime(false);
      pauseAutosaveRetries(false);
    };
  }, [slug, minutes]);

  useEffect(() => {
    const d = dialog.current;
    if (!d) return;
    if (locked) {
      if (!d.open) d.showModal();
      if (savedTitle.current === null) savedTitle.current = document.title;
      // The tab strip shows no patient's name either.
      document.title = l.tabTitle;
    } else {
      if (d.open) d.close();
      if (savedTitle.current !== null) {
        document.title = savedTitle.current;
        savedTitle.current = null;
      }
    }
  }, [locked, l.tabTitle]);

  const switchUser = () => {
    if (hasUnsavedWork() && !warned) {
      setWarned(true);
      return;
    }
    startLeaving(async () => {
      clearAutosaveQueue();
      await logoutAction();
      window.location.replace("/login");
    });
  };

  return (
    <dialog
      ref={dialog}
      aria-labelledby="idle-lock-title"
      // Escape does not close it. Chrome closes a modal on a second Escape
      // whatever cancel says, so a close while locked opens it again.
      onCancel={(e) => e.preventDefault()}
      onClose={() => {
        if (lockedRef.current) dialog.current?.showModal();
      }}
      className="m-0 h-dvh max-h-none w-screen max-w-none border-0 bg-night p-0 backdrop:bg-night"
      data-idle-lock={locked ? "on" : "off"}
    >
      {locked && (
        <div className="surface-night flex min-h-dvh flex-col items-center justify-center gap-8 p-6">
          <BrandMark size={56} />
          <div className="grid w-full max-w-[400px] gap-4 rounded-modal border border-line bg-surface p-6 shadow-modal">
            <div className="text-center">
              <h1 id="idle-lock-title" className="font-display text-xl font-semibold text-ink-900">
                {l.title}
              </h1>
              <p className="mt-1 text-sm font-medium text-ink-700">{userName}</p>
              <p className="mt-1 text-[0.8125rem] text-ink-500">{byTimer ? l.sub.replace("{n}", String(minutes)) : l.subNow}</p>
            </div>
            <UnlockForm
              hasPin={hasPin}
              hasPassword={hasPassword}
              sentTo={sentTo}
              onUnlocked={() => releaseRef.current()}
            />
          </div>
          <div className="grid max-w-[400px] justify-items-center gap-2 text-center">
            {warned && (
              <p className="text-[0.8125rem] text-white/80" role="alert" data-lock-unsaved>
                {l.unsaved}
              </p>
            )}
            <button
              type="button"
              onClick={switchUser}
              disabled={leaving}
              className="text-sm text-white/60 underline underline-offset-4 hover:text-white"
              data-lock-switch
            >
              {l.switchUser}
            </button>
          </div>
        </div>
      )}
    </dialog>
  );
}
