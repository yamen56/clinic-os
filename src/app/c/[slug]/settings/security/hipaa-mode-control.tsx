"use client";

import { useState, useTransition } from "react";
import { useI18n } from "@/lib/i18n/client";
import { Button } from "@/components/ui/button";
import { Input, Field } from "@/components/ui/input";
import { sendSecurityCodeAction, setHipaaModeAction } from "./actions";

type Step = "idle" | "code" | "password";

/**
 * The switch, as a short exchange rather than a toggle.
 *
 * A toggle would flip on the click and then ask. Here the click asks first: a
 * code to turn it on, the password (or a code) to turn it off. The state is held
 * here, so the page answers the click at once and the server's revalidation
 * only confirms it.
 */
export function HipaaModeControl({
  slug,
  on: initialOn,
  hasPassword,
  sentTo,
  canSendEmail,
}: {
  slug: string;
  on: boolean;
  hasPassword: boolean;
  sentTo: string;
  canSendEmail: boolean;
}) {
  const { t } = useI18n();
  const s = t.security;
  const [on, setOn] = useState(initialOn);
  const [step, setStep] = useState<Step>("idle");
  const [value, setValue] = useState("");
  const [devCode, setDevCode] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [busy, start] = useTransition();

  const errorText = (code: string, left?: number): string => {
    const known = (s.errors as Record<string, string>)[code];
    return (known ?? s.errors.failed).replace("{left}", String(left ?? 0));
  };

  const begin = () => {
    setError(null);
    setDone(null);
    setValue("");
    if (on && hasPassword) {
      setStep("password");
      return;
    }
    start(async () => {
      const r = await sendSecurityCodeAction(slug);
      if (!r.ok) {
        setError(errorText(r.error));
        return;
      }
      setDevCode("devCode" in r && r.devCode ? r.devCode : null);
      setStep("code");
    });
  };

  const confirm = () => {
    setError(null);
    const turnOn = !on;
    start(async () => {
      const r = await setHipaaModeAction(
        slug,
        turnOn,
        step === "password" ? { password: value } : { code: value }
      );
      if (!r.ok) {
        setError(errorText(r.error, r.attemptsLeft));
        if (r.error === "expired" || r.error === "too_many") setStep("idle");
        return;
      }
      setOn(turnOn);
      setStep("idle");
      setValue("");
      setDevCode(null);
      setDone(turnOn ? s.turnedOn : s.turnedOff);
    });
  };

  if (!on && !canSendEmail) {
    return <p className="rounded-md bg-sunken px-3 py-2 text-sm text-ink-700">{s.noEmail}</p>;
  }

  return (
    <section className="grid gap-3" data-hipaa-control>
      {step === "idle" && (
        <div className="flex flex-wrap items-center gap-3">
          <Button
            type="button"
            variant={on ? "outline" : "primary"}
            loading={busy}
            onClick={begin}
            data-hipaa-toggle
          >
            {on ? s.turnOff : s.turnOn}
          </Button>
          <span className="text-[0.8125rem] text-ink-500">{on ? s.turnOffNote : s.turnOnNote}</span>
        </div>
      )}
      {step !== "idle" && (
        <form
          className="grid max-w-sm gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            confirm();
          }}
        >
          <p className="text-sm text-ink-700">
            {step === "password" ? s.enterPassword : s.enterCode.replace("{email}", sentTo)}
          </p>
          {devCode && (
            <p className="rounded-ctl bg-sunken px-3 py-2 text-xs text-ink-700" data-hipaa-dev>
              {t.auth.verify.devCode.replace("{code}", devCode)}
            </p>
          )}
          <Field label={step === "password" ? t.common.password : t.auth.verify.codeLabel} required>
            {step === "password" ? (
              <Input
                type="password"
                dir="ltr"
                autoComplete="current-password"
                value={value}
                onChange={(e) => setValue(e.target.value)}
                required
                autoFocus
              />
            ) : (
              <Input
                dir="ltr"
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={6}
                className="text-center font-mono tracking-[0.3em]"
                value={value}
                onChange={(e) => setValue(e.target.value.replace(/\D/g, "").slice(0, 6))}
                required
                autoFocus
                data-hipaa-code
              />
            )}
          </Field>
          <div className="flex gap-2">
            <Button
              type="submit"
              variant={on ? "danger" : "primary"}
              loading={busy}
              disabled={step === "code" ? value.length !== 6 : !value}
              data-hipaa-confirm
            >
              {on ? s.confirmOff : s.confirmOn}
            </Button>
            <Button
              type="button"
              variant="ghost"
              onClick={() => {
                setStep("idle");
                setError(null);
                setValue("");
              }}
            >
              {t.common.cancel}
            </Button>
          </div>
        </form>
      )}
      {error && (
        <p className="rounded-md bg-danger-soft px-3 py-2 text-sm text-danger" role="alert">
          {error}
        </p>
      )}
      {done && <p className="text-sm font-medium text-ok">{done}</p>}
    </section>
  );
}
