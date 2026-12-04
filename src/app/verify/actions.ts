"use server";

import { getSession, safeNextPath } from "@/lib/auth";
import { sendSessionCode, verifySessionCode, type SendCodeResult } from "@/lib/mfa";

/** Where to go after /verify: a same-origin path, and never /verify itself. */
function afterVerify(next: unknown): string {
  const path = safeNextPath(typeof next === "string" ? next : null);
  if (!path || path === "/verify" || path.startsWith("/verify?")) return "/";
  return path;
}

export type SendState = SendCodeResult | { ok: false; error: "signed_out" };

/** Sends this session its code. `resend` is the button; the page arriving sends with false. */
export async function sendCodeAction(resend: boolean): Promise<SendState> {
  const s = await getSession();
  if (!s) return { ok: false, error: "signed_out" };
  return sendSessionCode(s, { resend });
}

export type VerifyState = {
  error?: "wrong" | "expired" | "too_many" | "signed_out";
  attemptsLeft?: number;
  /** Set on success: the page does a full load there, like signing in does. */
  to?: string;
} | null;

export async function verifyCodeAction(_prev: VerifyState, form: FormData): Promise<VerifyState> {
  const s = await getSession();
  if (!s) return { error: "signed_out", to: "/login" };
  const to = afterVerify(form.get("next"));
  if (s.mfaAt) return { to };
  const code = String(form.get("code") ?? "").replace(/\D/g, "");
  const r = await verifySessionCode(s, code, { trust: form.get("trust") === "on" });
  if (!r.ok) return { error: r.error, attemptsLeft: r.attemptsLeft };
  return { to };
}
