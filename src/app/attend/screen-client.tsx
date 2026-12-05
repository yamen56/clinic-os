"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { DateTime } from "luxon";
import { Delete, Fingerprint, LogIn, LogOut, MonitorX, UserRound } from "lucide-react";
import { useI18n } from "@/lib/i18n/client";
import { Button } from "@/components/ui/button";
import { SelfieCapture } from "@/components/attendance/selfie";

type Person = { id: string; name: string; hasPin: boolean };

type Props =
  | { state: "unpaired" | "off" }
  | {
      state: "ready";
      clinicName: string;
      tz: string;
      desk: boolean;
      kiosk: boolean;
      photo: boolean;
      people: Person[];
    };

const lx = (locale: string) => (locale === "ar" ? "ar-JO-u-nu-latn" : "en-GB");
/** A name picked and then left: back to the code after this long. */
const IDLE_MS = 30_000;

/**
 * The reception screen (HR step 3a). Shows the code that changes every 30
 * seconds — a QR for the phone's camera and four digits to type — and, when
 * the owner turned the kiosk on, a way to clock in with a name and a PIN.
 */
export function ReceptionScreen(props: Props) {
  const { t, locale } = useI18n();
  const T = t.attendance;
  const [code, setCode] = useState<{ svg: string | null; digits: string | null; until: number } | null>(null);
  const [lost, setLost] = useState<"unpaired" | "off" | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [picking, setPicking] = useState(false);
  const [person, setPerson] = useState<Person | null>(null);
  const [pin, setPin] = useState("");
  const [selfie, setSelfie] = useState(false);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string; kind?: "in" | "out" } | null>(null);
  const idle = useRef<ReturnType<typeof setTimeout> | null>(null);
  const ready = props.state === "ready";

  // The code, fetched again the moment it changes.
  useEffect(() => {
    if (!ready) return;
    let timer: ReturnType<typeof setTimeout>;
    let live = true;
    const load = async () => {
      try {
        const r = await fetch("/attend/code", { cache: "no-store" });
        if (r.status === 401) return live && setLost("unpaired");
        if (r.status === 409) return live && setLost("off");
        const j = (await r.json()) as { svg: string | null; digits: string | null; changesInMs: number };
        if (!live) return;
        setCode({ svg: j.svg, digits: j.digits, until: Date.now() + j.changesInMs });
        timer = setTimeout(load, j.changesInMs + 300);
      } catch {
        timer = setTimeout(load, 5000);
      }
    };
    void load();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [ready]);

  useEffect(() => {
    const i = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(i);
  }, []);

  const reset = useCallback(() => {
    setPicking(false);
    setPerson(null);
    setPin("");
    setSelfie(false);
  }, []);

  // Somebody who walked off half-way leaves the screen as it was.
  useEffect(() => {
    if (idle.current) clearTimeout(idle.current);
    if (picking || person) idle.current = setTimeout(reset, IDLE_MS);
    return () => {
      if (idle.current) clearTimeout(idle.current);
    };
  }, [picking, person, pin, reset]);

  useEffect(() => {
    if (!result) return;
    const x = setTimeout(() => setResult(null), 5000);
    return () => clearTimeout(x);
  }, [result]);

  if (props.state !== "ready" || lost) {
    const which = lost ?? (props.state === "ready" ? "off" : props.state);
    return (
      <main className="grid min-h-dvh place-items-center bg-canvas p-6">
        <div className="max-w-md text-center" data-attend-state={which}>
          <MonitorX className="mx-auto mb-3 h-10 w-10 text-ink-400" />
          <p className="text-base text-ink-700">{which === "unpaired" ? T.notPaired : T.screenOff}</p>
        </div>
      </main>
    );
  }

  const clock = DateTime.fromMillis(now).setZone(props.tz).setLocale(lx(locale));
  const secs = code ? Math.max(0, Math.ceil((code.until - now) / 1000)) : null;

  const send = async (photo?: string) => {
    if (!person) return;
    setBusy(true);
    const r = await fetch("/attend/punch", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ memberId: person.id, pin, photo }),
    }).catch(() => null);
    setBusy(false);
    const j = r ? ((await r.json().catch(() => ({}))) as { error?: string; kind?: "in" | "out"; at?: string; name?: string }) : { error: "network" };
    if (j.error === "wrong_pin") {
      setPin("");
      setSelfie(false);
      return setResult({ ok: false, text: T.kioskWrongPin });
    }
    if (j.error === "too_many") {
      reset();
      return setResult({ ok: false, text: T.tooMany });
    }
    if (j.error || !j.at || !j.kind) {
      reset();
      return setResult({ ok: false, text: t.common.genericError });
    }
    const time = DateTime.fromISO(j.at).setZone(props.tz).toFormat("HH:mm");
    reset();
    setResult({ ok: true, kind: j.kind, text: (j.kind === "in" ? T.kioskDoneIn : T.kioskDoneOut).replace("{name}", j.name ?? person.name).replace("{time}", time) });
  };

  const submitPin = () => {
    if (pin.length < 4) return;
    if (props.photo) setSelfie(true);
    else void send();
  };

  return (
    <main className="flex min-h-dvh flex-col bg-canvas" data-attend-screen>
      <header className="flex items-center justify-between gap-4 border-b border-line bg-surface px-6 py-4">
        <div className="text-lg font-semibold text-ink-900">{props.clinicName}</div>
        <div className="text-end">
          <div className="text-2xl font-semibold text-ink-900 tnum">{clock.toFormat("HH:mm")}</div>
          <div className="text-[0.8125rem] text-ink-500">{clock.toFormat("cccc d LLLL")}</div>
        </div>
      </header>

      <div className="flex flex-1 flex-col items-center justify-center gap-6 p-6">
        {result && (
          <div
            className={`flex items-center gap-3 rounded-card px-5 py-4 text-lg font-semibold ${result.ok ? "bg-st-confirmed-soft text-st-confirmed" : "bg-danger-soft text-danger"}`}
            data-attend-result={result.ok ? result.kind : "error"}
          >
            {result.ok && (result.kind === "in" ? <LogIn className="h-6 w-6" /> : <LogOut className="h-6 w-6" />)}
            {result.text}
          </div>
        )}

        {!picking && !person && (
          <>
            <h1 className="text-xl font-semibold text-ink-900">{T.screenTitle}</h1>
            {props.desk && code?.svg && (
              <div className="grid justify-items-center gap-3" data-attend-code>
                <div className="w-[min(18rem,70vw)] rounded-card bg-white p-3 shadow-card [&_svg]:h-auto [&_svg]:w-full" dangerouslySetInnerHTML={{ __html: code.svg }} />
                <div className="text-[0.875rem] text-ink-500">{T.screenScan}</div>
                <div className="text-5xl font-bold tracking-[0.3em] text-ink-900 tnum" dir="ltr" data-attend-digits={code.digits ?? ""}>
                  {code.digits}
                </div>
                <div className="text-[0.875rem] text-ink-500">{T.screenOrType}</div>
                {secs !== null && <div className="text-[0.75rem] text-ink-400 tnum">{T.screenChanges.replace("{s}", String(secs))}</div>}
              </div>
            )}
            {props.kiosk && (
              <Button size="lg" variant={props.desk ? "outline" : "primary"} onClick={() => setPicking(true)} data-attend-kiosk>
                <Fingerprint className="h-5 w-5" />
                {T.kioskStart}
              </Button>
            )}
          </>
        )}

        {picking && !person && (
          <div className="grid w-full max-w-3xl gap-4" data-attend-people>
            <h2 className="text-center text-lg font-semibold text-ink-900">{T.kioskPick}</h2>
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
              {props.people.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => (p.hasPin ? setPerson(p) : setResult({ ok: false, text: T.kioskNoPin.replace("{name}", p.name) }))}
                  className="flex min-h-14 items-center gap-2 rounded-card border border-line bg-surface px-4 py-3 text-start text-base font-semibold text-ink-900 hover:bg-sunken"
                  data-attend-person={p.id}
                >
                  <UserRound className="h-5 w-5 shrink-0 text-ink-500" />
                  <span className="min-w-0 truncate">{p.name}</span>
                </button>
              ))}
            </div>
            <Button variant="ghost" onClick={reset}>
              {T.kioskBack}
            </Button>
          </div>
        )}

        {person && (
          <div className="grid w-full max-w-xs gap-4" data-attend-pin>
            <div className="text-center">
              <div className="text-lg font-semibold text-ink-900">{person.name}</div>
              <div className="text-[0.875rem] text-ink-500">{T.kioskPin}</div>
            </div>
            <div className="flex h-12 items-center justify-center gap-3 rounded-ctl border border-line bg-surface text-2xl tracking-[0.4em]" dir="ltr">
              {"•".repeat(pin.length) || <span className="text-ink-300">····</span>}
            </div>
            <div className="grid grid-cols-3 gap-2" dir="ltr">
              {["1", "2", "3", "4", "5", "6", "7", "8", "9"].map((d) => (
                <button key={d} type="button" onClick={() => setPin((x) => (x.length < 8 ? x + d : x))} className="h-14 rounded-ctl border border-line bg-surface text-xl font-semibold text-ink-900 hover:bg-sunken" data-pin-key={d}>
                  {d}
                </button>
              ))}
              <button type="button" onClick={() => setPin((x) => x.slice(0, -1))} className="grid h-14 place-items-center rounded-ctl border border-line bg-surface text-ink-700 hover:bg-sunken" aria-label="⌫">
                <Delete className="h-5 w-5" />
              </button>
              <button type="button" onClick={() => setPin((x) => (x.length < 8 ? x + "0" : x))} className="h-14 rounded-ctl border border-line bg-surface text-xl font-semibold text-ink-900 hover:bg-sunken" data-pin-key="0">
                0
              </button>
              <Button className="h-14" onClick={submitPin} disabled={pin.length < 4} loading={busy} data-pin-ok>
                OK
              </Button>
            </div>
            <Button variant="ghost" onClick={reset}>
              {T.kioskBack}
            </Button>
          </div>
        )}
      </div>

      <SelfieCapture open={selfie} onClose={() => setSelfie(false)} onPhoto={(p) => void send(p)} hint={T.selfieHint} />
    </main>
  );
}
