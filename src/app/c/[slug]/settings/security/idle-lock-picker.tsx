"use client";

import { useState, useTransition } from "react";
import { useI18n } from "@/lib/i18n/client";
import { setIdleLockMinutesAction } from "./actions";

const CHOICES = [5, 10, 15, 30, 60] as const;

/**
 * How long a screen may sit unused before it locks (migration 0133).
 *
 * The choice is held here, so the pressed button moves on the click. The
 * server's answer only confirms it, or puts it back if it was refused.
 */
export function IdleLockPicker({ slug, minutes: initial }: { slug: string; minutes: number }) {
  const { t } = useI18n();
  const s = t.security;
  const [minutes, setMinutes] = useState(initial);
  const [saved, setSaved] = useState(false);
  const [, start] = useTransition();

  const choose = (n: number) => {
    if (n === minutes) return;
    const before = minutes;
    setMinutes(n);
    setSaved(false);
    start(async () => {
      const r = await setIdleLockMinutesAction(slug, n);
      if (!r.ok) setMinutes(before);
      else setSaved(true);
    });
  };

  return (
    <section className="grid gap-2" data-idle-lock-picker>
      <h3 className="text-sm font-semibold text-ink-700">{s.lockAfter}</h3>
      <div className="flex flex-wrap items-center gap-3">
        <div role="radiogroup" aria-label={s.lockAfter} className="inline-flex rounded-full bg-ink-900/5 p-0.5">
          {CHOICES.map((n) => (
            <button
              key={n}
              type="button"
              role="radio"
              aria-checked={minutes === n}
              onClick={() => choose(n)}
              className={`touch-manipulation rounded-full px-3.5 py-1.5 text-[0.8125rem] font-semibold transition-colors duration-140 ease-out ${
                minutes === n ? "bg-segment text-ink-900 shadow-card" : "text-ink-500 hover:text-ink-700"
              }`}
              data-lock-minutes={n}
            >
              {s.lockMinutes.replace("{n}", String(n))}
            </button>
          ))}
        </div>
        {saved && <span className="text-[0.8125rem] text-ok">{s.lockSaved}</span>}
      </div>
      <p className="text-[0.8125rem] text-ink-500">{s.lockNote}</p>
    </section>
  );
}
