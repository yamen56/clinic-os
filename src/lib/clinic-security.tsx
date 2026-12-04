"use client";

import { createContext, useContext, type ReactNode } from "react";

/**
 * The clinic's HIPAA mode, for client components (migration 0132).
 *
 * Set by the clinic layout. A screen reads it to leave out what the mode
 * withholds: the Lock button in the shell now, and browser dictation later.
 */
export type ClinicSecurity = { hipaaMode: boolean };

const Ctx = createContext<ClinicSecurity>({ hipaaMode: false });

export function ClinicSecurityProvider({ value, children }: { value: ClinicSecurity; children: ReactNode }) {
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useClinicSecurity(): ClinicSecurity {
  return useContext(Ctx);
}

/** The event the lock screen listens for (components/idle-lock.tsx). */
export const LOCK_NOW_EVENT = "cos:lock-now";

/** Locks the screen now, as if it had been left alone. */
export function lockScreenNow(): void {
  window.dispatchEvent(new Event(LOCK_NOW_EVENT));
}
