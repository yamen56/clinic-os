"use client";

import { useState } from "react";
import { Modal } from "@/components/ui/modal";
import { Button } from "@/components/ui/button";
import { Field, Input } from "@/components/ui/input";
import type { Dict } from "@/lib/i18n";

/**
 * "Prove it is still you" — the password, again, before something irreversible
 * or wholesale.
 *
 * Being signed in means somebody authenticated on this device sometime in the
 * last week. That is the right question for the whole product except the few
 * places where one click produces every record the clinic holds; there, an
 * unattended laptop and a legitimate owner look identical, and the password is
 * the only thing that tells them apart.
 *
 * Driven by the server rather than by the button: the caller fires its request
 * as normal, and only if the endpoint answers `reauth_required` does this
 * appear. That ordering matters — it means a new dangerous endpoint is
 * protected the moment it returns that code, without anybody remembering to add
 * a prompt to the screen in front of it, and it means the prompt can never be
 * the *only* thing standing in the way.
 */
export function ReauthPrompt({
  open,
  onClose,
  onVerified,
  t,
  body,
}: {
  open: boolean;
  onClose: () => void;
  /** Called once the password has been accepted; retry the original request here. */
  onVerified: () => void;
  t: Dict;
  /** Overrides the default explanation, for a caller that is not the export. */
  body?: string;
}) {
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /*
    "code" once the person asked for an emailed code instead: the way in for an
    account that signs in only with Google or Apple and has no password to give.
  */
  const [mode, setMode] = useState<"password" | "code">("password");
  const [sentTo, setSentTo] = useState("");
  const [devCode, setDevCode] = useState<string | null>(null);

  const close = () => {
    // Never leave a typed password sitting in state behind a closed modal.
    setPassword("");
    setError(null);
    setBusy(false);
    setMode("password");
    setDevCode(null);
    onClose();
  };

  const askForCode = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/me/reauth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sendCode: true }),
      });
      const j = (await res.json().catch(() => ({}))) as { sentTo?: string; devCode?: string };
      if (res.ok) {
        setMode("code");
        setPassword("");
        setSentTo(j.sentTo ?? "");
        setDevCode(j.devCode ?? null);
      } else {
        setError(res.status === 429 ? t.auth.reauthTooMany : t.auth.verify.errors.email_failed);
      }
    } catch {
      setError(t.auth.verify.errors.email_failed);
    }
    setBusy(false);
  };

  const submit = async () => {
    if (!password || busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/me/reauth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(mode === "code" ? { code: password } : { password }),
      });
      if (res.ok) {
        setPassword("");
        setBusy(false);
        onClose();
        onVerified();
        return;
      }
      setError(
        res.status === 429 ? t.auth.reauthTooMany : mode === "code" ? t.auth.reauthCodeWrong : t.auth.reauthWrong
      );
    } catch {
      setError(t.auth.reauthWrong);
    }
    setBusy(false);
  };

  return (
    <Modal
      open={open}
      onClose={close}
      title={t.auth.reauthTitle}
      footer={
        <>
          <Button variant="outline" onClick={close}>
            {t.common.cancel}
          </Button>
          <Button onClick={submit} disabled={!password || busy}>
            {t.auth.reauthConfirm}
          </Button>
        </>
      }
    >
      <p className="mb-3 text-[0.8125rem] leading-relaxed text-ink-700">{body ?? t.auth.reauthBody}</p>
      {mode === "code" && (
        <p className="mb-3 text-[0.8125rem] text-ink-700">{t.auth.reauthCodeSent.replace("{email}", sentTo)}</p>
      )}
      {devCode && (
        <p className="mb-3 rounded-ctl bg-sunken px-3 py-2 text-xs text-ink-700">
          {t.auth.verify.devCode.replace("{code}", devCode)}
        </p>
      )}
      <Field label={mode === "code" ? t.auth.verify.codeLabel : t.auth.reauthPassword}>
        <Input
          key={mode}
          type={mode === "code" ? "text" : "password"}
          inputMode={mode === "code" ? "numeric" : undefined}
          dir="ltr"
          value={password}
          autoFocus
          autoComplete={mode === "code" ? "one-time-code" : "current-password"}
          onChange={(e) =>
            setPassword(mode === "code" ? e.target.value.replace(/\D/g, "").slice(0, 6) : e.target.value)
          }
          // Enter submits: this is a one-field form and reaching for the mouse
          // to confirm a password is the kind of friction that gets a control
          // switched off.
          onKeyDown={(e) => {
            if (e.key === "Enter") void submit();
          }}
        />
      </Field>
      {error && <p className="mt-2 text-[0.8125rem] text-danger">{error}</p>}
      {mode === "password" && (
        <button
          type="button"
          onClick={() => void askForCode()}
          disabled={busy}
          className="mt-3 text-[0.8125rem] text-ink-500 underline underline-offset-4 hover:text-ink-900"
        >
          {t.auth.reauthUseCode}
        </button>
      )}
    </Modal>
  );
}
