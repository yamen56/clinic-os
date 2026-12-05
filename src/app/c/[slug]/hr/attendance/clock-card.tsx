"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { DateTime } from "luxon";
import { LogIn, LogOut, MapPin } from "lucide-react";
import { useI18n } from "@/lib/i18n/client";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Modal } from "@/components/ui/modal";
import { useToast } from "@/components/ui/toast";
import { SelfieCapture } from "@/components/attendance/selfie";
import type { ClockState } from "@/lib/attendance/load";
import { GOOD_REASONS, type Confidence, type Reason } from "@/lib/attendance/evidence";
import { clockAction } from "./actions";

export const CONF_BADGE: Record<Confidence, "ok" | "brand" | "late"> = { verified: "ok", likely: "brand", check: "late" };

/** One reading of the phone's position, or null when it will not give one. */
function locate(): Promise<{ lat: number; lng: number; accuracy: number } | null> {
  return new Promise((resolve) => {
    if (typeof navigator === "undefined" || !navigator.geolocation) return resolve(null);
    navigator.geolocation.getCurrentPosition(
      (p) => resolve({ lat: p.coords.latitude, lng: p.coords.longitude, accuracy: p.coords.accuracy }),
      () => resolve(null),
      { enableHighAccuracy: true, timeout: 12_000, maximumAge: 0 }
    );
  });
}

/**
 * Clock in and out on the phone (HR steps 2 and 3a, 2026-12-05), by whichever
 * ways the owner turned on:
 *   phone  the press asks the phone where it is, once;
 *   desk   the four digits on the reception screen, typed here — or, when the
 *          phone's camera opened the screen's QR, the code it carried (`scan`).
 * With the photo safeguard on, a picture is taken before anything is sent.
 * The server decides how far to believe it; the page never does. Answers the
 * finger: the card turns at once, and the page's fresh props replace it when
 * the action has revalidated.
 */
export function ClockCard({
  slug,
  tz,
  state,
  today,
  ways,
  photo,
  scan,
}: {
  slug: string;
  tz: string;
  state: ClockState;
  /** "09:00–14:00, 17:00–21:00", or null when they are not on the rota today. */
  today: string | null;
  ways: { phone: boolean; desk: boolean };
  /** The owner asks for a photo with every clock-in. */
  photo: boolean;
  /** The reception screen's QR, as the camera opened it. */
  scan?: { screen: string; token: string };
}) {
  const { t, locale } = useI18n();
  const T = t.attendance;
  const { toast } = useToast();
  const router = useRouter();
  const [open, setOpen] = useState(state.open);
  const [last, setLast] = useState(state.last);
  const [busy, setBusy] = useState<"locating" | "saving" | null>(null);
  const [notice, setNotice] = useState(false);
  const [digits, setDigits] = useState("");
  const [selfie, setSelfie] = useState(false);
  // Kept between the photo, the privacy notice and the send, so nobody is asked twice.
  const shot = useRef<string | null>(null);
  const noticeOk = useRef(false);

  const byCode = !!scan || (ways.desk && digits.length === 4);
  const canPress = !!scan || byCode || ways.phone;

  const time = (iso: string) =>
    DateTime.fromISO(iso).setZone(tz).setLocale(locale === "ar" ? "ar-JO-u-nu-latn" : "en-GB").toFormat("HH:mm");
  const why = (reasons: Reason[]) =>
    reasons
      .filter((r) => !GOOD_REASONS.has(r))
      .map((r) => T.reasons[r])
      .join(" · ");

  const send = async () => {
    const kind = open ? "out" : "in";
    let fix: Awaited<ReturnType<typeof locate>> = null;
    if (!byCode) {
      setBusy("locating");
      fix = await locate();
    }
    setBusy("saving");
    const r = await clockAction(slug, {
      kind,
      fix,
      noticeOk: noticeOk.current,
      desk: scan ? { screen: scan.screen, token: scan.token } : byCode ? { digits } : undefined,
      photo: shot.current ?? undefined,
    });
    setBusy(null);
    if (r.error === "notice") return setNotice(true);
    if (r.error === "already_in" || r.error === "not_in") {
      shot.current = null;
      toast(r.error === "already_in" ? T.alreadyIn : T.notInYet, "error");
      return router.refresh();
    }
    if (r.error === "bad_code") {
      setDigits("");
      return toast(T.badCode, "error");
    }
    if (r.error === "too_many") return toast(T.tooMany, "error");
    if (r.error === "off") return toast(T.off, "error");
    if (r.error || !r.at || !r.confidence) return toast(t.common.genericError, "error");
    shot.current = null;
    setDigits("");
    setOpen(kind === "in");
    setLast({ kind, at: r.at, confidence: r.confidence, reasons: r.reasons ?? [] });
    if (r.confidence === "check") toast(T.sentForLook.replace("{why}", why(r.reasons ?? [])), "error");
    else toast(kind === "in" ? T.clockedIn : T.clockedOut);
    if (!byCode && !fix) toast(T.noLocation, "error");
  };

  const press = () => {
    if (photo && !shot.current) return setSelfie(true);
    void send();
  };

  return (
    <Card>
      <div className="grid gap-3 p-4" data-clock data-clock-state={open ? "in" : "out"} data-clock-scan={scan ? "" : undefined}>
        {scan && (
          <div>
            <div className="text-sm font-semibold text-ink-900">{T.scanTitle}</div>
            <p className="mt-0.5 text-[0.8125rem] text-ink-500">{T.scanHint}</p>
          </div>
        )}
        <div className="flex flex-wrap items-center gap-3">
          <div className="min-w-0 flex-1">
            <div className="text-base font-semibold text-ink-900" data-clock-status>
              {open && last ? T.inSince.replace("{time}", time(last.at)) : last?.kind === "out" ? T.outAt.replace("{time}", time(last.at)) : T.notIn}
            </div>
            <div className="mt-1 flex flex-wrap items-center gap-2 text-[0.8125rem] text-ink-500">
              <span className="tnum">{today ? T.todayHours.replace("{hours}", today) : T.todayOff}</span>
              {last && (
                <Badge status={CONF_BADGE[last.confidence]} dot>
                  <span data-clock-confidence={last.confidence}>{T.conf[last.confidence]}</span>
                </Badge>
              )}
            </div>
          </div>
          {ways.desk && !scan && (
            <label className="grid gap-1">
              <span className="text-[0.75rem] font-semibold text-ink-500">{T.codeLabel}</span>
              <Input
                value={digits}
                onChange={(e) => setDigits(e.target.value.replace(/\D/g, "").slice(0, 4))}
                inputMode="numeric"
                autoComplete="one-time-code"
                placeholder={T.codePlaceholder}
                dir="ltr"
                className="h-11 w-32 text-center text-lg tracking-[0.3em] tnum"
                data-clock-code
              />
            </label>
          )}
          <Button
            size="lg"
            variant={open ? "outline" : "primary"}
            onClick={press}
            disabled={!canPress}
            loading={busy !== null}
            className="w-full sm:w-auto"
            data-clock-button
          >
            {busy === "locating" ? <MapPin className="h-4 w-4" /> : open ? <LogOut className="h-4 w-4" /> : <LogIn className="h-4 w-4" />}
            {busy === "locating" ? T.locating : open ? T.clockOut : T.clockIn}
          </Button>
        </div>
      </div>

      <Modal
        open={notice}
        onClose={() => setNotice(false)}
        title={T.noticeTitle}
        footer={
          <Button
            onClick={() => {
              setNotice(false);
              noticeOk.current = true;
              void send();
            }}
            data-clock-notice-ok
          >
            {T.noticeOk}
          </Button>
        }
      >
        <p className="text-sm leading-relaxed text-ink-700" data-clock-notice>
          {T.noticeBody}
        </p>
      </Modal>

      <SelfieCapture
        open={selfie}
        onClose={() => setSelfie(false)}
        onPhoto={(p) => {
          shot.current = p;
          setSelfie(false);
          void send();
        }}
        hint={T.selfieHint}
      />
    </Card>
  );
}
