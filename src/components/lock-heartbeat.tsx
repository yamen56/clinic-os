"use client";

import { useEffect } from "react";

/**
 * Keeps a HIPAA-mode session open while the signing tablet is in a patient's
 * hands (migration 0133).
 *
 * A patient reading a long consent form touches nothing for minutes at a time.
 * Without this the session would lock under them, and their signature would
 * be refused when they pressed Sign. The tablet has its own lock: leaving it
 * needs the staff PIN. So this view sends a heartbeat every minute while it
 * is on screen, and never shows the lock screen.
 */
export function LockHeartbeat({ slug }: { slug: string }) {
  useEffect(() => {
    const beat = () => {
      if (document.visibilityState !== "visible") return;
      try {
        // Other tabs of this browser count the tablet as in use too.
        localStorage.setItem("cos-lock:activity", String(Date.now()));
      } catch {}
      void fetch(`/api/c/${encodeURIComponent(slug)}/activity`, { method: "POST" }).catch(() => {});
    };
    beat();
    const timer = setInterval(beat, 60_000);
    document.addEventListener("visibilitychange", beat);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", beat);
    };
  }, [slug]);
  return null;
}
