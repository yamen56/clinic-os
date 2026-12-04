"use client";

import { useActionState, useEffect, useRef, useState, useTransition } from "react";
import { useI18n } from "@/lib/i18n/client";
import { Button } from "@/components/ui/button";
import { Input, Field } from "@/components/ui/input";
import { sendCodeAction, verifyCodeAction, type SendState } from "./actions";

const RESEND_AFTER_SECONDS = 60;

export function VerifyForm({ next, sentTo }: { next: string; sentTo: string }) {
  const { t } = useI18n();
  const v = t.auth.verify;
  const [state, formAction, pending] = useActionState(verifyCodeAction, null);
  const [send, setSend] = useState<SendState | null>(null);
  const [sending, startSend] = useTransition();
  const [resent, setResent] = useState(false);
  const [wait, setWait] = useState(RESEND_AFTER_SECONDS);
  const [code, setCode] = useState("");
  const formRef = useRef<HTMLFormElement>(null);
  const asked = useRef(false);

  const ask = (resend: boolean) =>
    startSend(async () => {
      const r = await sendCodeAction(resend);
      setSend(r);
      if (!r.ok && r.error === "signed_out") window.location.replace("/login");
      if (r.ok) {
        setWait(RESEND_AFTER_SECONDS);
        setResent(resend);
        setCode("");
      } else if (r.error === "wait" && r.waitSeconds) {
        setWait(r.waitSeconds);
      }
    });

  /*
    The code goes out once the form is on screen, not when the page renders. A
    reload, or React running this effect twice, is answered by the server with
    "the one from a minute ago still stands" rather than a second email.
  */
  useEffect(() => {
    if (asked.current) return;
    asked.current = true;
    ask(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (wait <= 0) return;
    const id = setTimeout(() => setWait((w) => w - 1), 1000);
    return () => clearTimeout(id);
  }, [wait]);

  // A full document load, as signing in does: a fresh request carrying the now-verified session.
  useEffect(() => {
    if (state?.to) window.location.replace(state.to);
  }, [state?.to]);

  // A wrong code is cleared, so the next six digits go in without deleting the last six first.
  useEffect(() => {
    if (state?.error) setCode("");
  }, [state]);

  const sendError =
    send && !send.ok && send.error !== "signed_out"
      ? v.errors[send.error].replace("{s}", String(send.waitSeconds ?? wait))
      : null;
  const verifyError = state?.error
    ? state.error === "signed_out"
      ? null
      : v.errors[state.error].replace("{left}", String(state.attemptsLeft ?? 0))
    : null;
  const busy = pending || !!state?.to;

  return (
    <div className="w-full max-w-[420px]">
      <form
        ref={formRef}
        action={formAction}
        className="grid gap-4 rounded-modal border border-line bg-surface p-6 shadow-modal"
      >
        <div className="mb-1 text-center">
          <h1 className="font-display text-xl font-semibold text-ink-900">{v.title}</h1>
          <p className="mt-1 text-sm text-ink-500">
            {sending && !send ? v.sending : v.sub.replace("{email}", sentTo)}
          </p>
          <p className="mt-2 text-[0.8125rem] text-ink-400">{v.why}</p>
        </div>
        <input type="hidden" name="next" value={next} />
        <Field label={v.codeLabel} required>
          <Input
            name="code"
            value={code}
            onChange={(e) => {
              const digits = e.target.value.replace(/\D/g, "").slice(0, 6);
              setCode(digits);
              // Six digits send themselves, as the booking code does.
              if (digits.length === 6) setTimeout(() => formRef.current?.requestSubmit(), 0);
            }}
            inputMode="numeric"
            autoComplete="one-time-code"
            pattern="\d{6}"
            maxLength={6}
            dir="ltr"
            className="text-center font-mono text-xl tracking-[0.4em]"
            required
            autoFocus
            data-verify-code
          />
        </Field>
        <label className="flex items-start gap-2.5 text-sm text-ink-700">
          <input type="checkbox" name="trust" className="mt-0.5 h-4 w-4 shrink-0 accent-brand-700" data-verify-trust />
          <span>
            {v.trust}
            <span className="block text-[0.8125rem] text-ink-400">{v.trustHint}</span>
          </span>
        </label>
        {send?.ok && send.devCode && (
          <p className="rounded-ctl bg-sunken px-3 py-2 text-center text-xs text-ink-700" data-verify-dev>
            {v.devCode.replace("{code}", send.devCode)}
          </p>
        )}
        {(verifyError || sendError) && (
          <p className="rounded-md bg-danger-soft px-3 py-2 text-sm text-danger" role="alert">
            {verifyError ?? sendError}
          </p>
        )}
        {resent && send?.ok && !verifyError && <p className="text-center text-sm text-ink-500">{v.resent}</p>}
        <Button type="submit" size="lg" loading={busy} disabled={code.length !== 6}>
          {v.submit}
        </Button>
        <button
          type="button"
          onClick={() => ask(true)}
          disabled={sending || wait > 0}
          className="text-center text-[0.8125rem] text-ink-500 underline underline-offset-4 hover:text-ink-900 disabled:no-underline disabled:opacity-60"
        >
          {wait > 0 ? v.resendIn.replace("{s}", String(wait)) : v.resend}
        </button>
      </form>
    </div>
  );
}
