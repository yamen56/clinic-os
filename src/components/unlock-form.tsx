"use client";

import { useState } from "react";
import { useI18n } from "@/lib/i18n/client";
import { Button } from "@/components/ui/button";
import { Field, Input } from "@/components/ui/input";

type Method = "pin" | "password" | "code";

/**
 * Opens a locked screen (migration 0133): the person's PIN, their password, or
 * a code emailed to them. Shared by the lock screen over an open page and by
 * /unlock for a fresh page load.
 *
 * The PIN comes first when there is one, because it is the quick way back.
 * Someone who signs in only with Google or Apple and has no PIN gets the
 * emailed code. The code is sent only when asked for, never on its own each
 * time the screen locks.
 */
export function UnlockForm({
  hasPin,
  hasPassword,
  sentTo,
  onUnlocked,
}: {
  hasPin: boolean;
  hasPassword: boolean;
  /** The masked email address, for "We sent a code to …". */
  sentTo: string;
  onUnlocked: () => void;
}) {
  const { t } = useI18n();
  const l = t.lock;
  const [method, setMethod] = useState<Method>(hasPin ? "pin" : hasPassword ? "password" : "code");
  const [codeSent, setCodeSent] = useState(false);
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [devCode, setDevCode] = useState<string | null>(null);
  const [shownTo, setShownTo] = useState(sentTo);

  const post = (body: unknown) =>
    fetch("/api/me/unlock", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

  const signedOut = () => {
    setError(l.signedOut);
    setTimeout(() => window.location.replace("/login"), 1200);
  };

  const switchTo = (m: Method) => {
    setMethod(m);
    setValue("");
    setError(null);
  };

  const askCode = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await post({ sendCode: true });
      const j = (await res.json().catch(() => ({}))) as { sentTo?: string; devCode?: string };
      if (res.status === 401) return signedOut();
      if (!res.ok) {
        setError(res.status === 429 ? l.throttled : l.failed);
        return;
      }
      switchTo("code");
      setCodeSent(true);
      if (j.sentTo) setShownTo(j.sentTo);
      setDevCode(j.devCode ?? null);
    } catch {
      setError(l.failed);
    } finally {
      setBusy(false);
    }
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!value || busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await post({ method, secret: value });
      if (res.ok) {
        setValue("");
        setDevCode(null);
        setCodeSent(false);
        onUnlocked();
        return;
      }
      const j = (await res.json().catch(() => ({}))) as { left?: number };
      setValue("");
      if (res.status === 401) return signedOut();
      if (res.status === 429) setError(l.throttled);
      else setError(l.wrong.replace("{left}", String(j.left ?? 0)));
    } catch {
      setError(l.failed);
    } finally {
      setBusy(false);
    }
  };

  const needCode = method === "code" && !codeSent;

  return (
    <div className="grid gap-4" data-unlock-form data-unlock-method={method}>
      {needCode ? (
        <Button type="button" onClick={() => void askCode()} loading={busy} data-unlock-ask-code>
          {l.useCode}
        </Button>
      ) : (
        <form className="grid gap-4" onSubmit={submit}>
          {method === "code" && (
            <p className="text-sm text-ink-700">{l.codeSent.replace("{email}", shownTo)}</p>
          )}
          {devCode && (
            <p className="rounded-ctl bg-sunken px-3 py-2 text-center text-xs text-ink-700" data-unlock-dev>
              {t.auth.verify.devCode.replace("{code}", devCode)}
            </p>
          )}
          <Field
            label={method === "pin" ? l.pin : method === "password" ? l.password : t.auth.verify.codeLabel}
          >
            <Input
              key={method}
              type={method === "code" ? "text" : "password"}
              inputMode={method === "password" ? undefined : "numeric"}
              autoComplete={
                method === "code" ? "one-time-code" : method === "password" ? "current-password" : "off"
              }
              maxLength={method === "pin" ? 8 : method === "code" ? 6 : undefined}
              dir="ltr"
              autoFocus
              value={value}
              className={method === "password" ? undefined : "text-center font-mono tracking-[0.3em]"}
              onChange={(e) =>
                setValue(method === "password" ? e.target.value : e.target.value.replace(/\D/g, ""))
              }
              data-unlock-input
            />
          </Field>
          <Button type="submit" loading={busy} disabled={!value} data-unlock-submit>
            {l.unlock}
          </Button>
        </form>
      )}
      {error && (
        <p className="rounded-md bg-danger-soft px-3 py-2 text-sm text-danger" role="alert">
          {error}
        </p>
      )}
      <div className="flex flex-wrap justify-center gap-x-4 gap-y-2 text-[0.8125rem]">
        {method !== "pin" && hasPin && (
          <button type="button" className="text-ink-500 underline underline-offset-4 hover:text-ink-900" onClick={() => switchTo("pin")}>
            {l.usePin}
          </button>
        )}
        {method !== "password" && hasPassword && (
          <button type="button" className="text-ink-500 underline underline-offset-4 hover:text-ink-900" onClick={() => switchTo("password")}>
            {l.usePassword}
          </button>
        )}
        {method !== "code" && (
          <button
            type="button"
            className="text-ink-500 underline underline-offset-4 hover:text-ink-900"
            onClick={() => void askCode()}
            data-unlock-use-code
          >
            {l.useCode}
          </button>
        )}
      </div>
    </div>
  );
}
