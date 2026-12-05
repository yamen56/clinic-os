"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { DateTime } from "luxon";
import { LogIn, LogOut, MapPin } from "lucide-react";
import { useI18n } from "@/lib/i18n/client";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Modal } from "@/components/ui/modal";
import { useToast } from "@/components/ui/toast";
import type { ClockState } from "@/lib/attendance/load";
import type { Confidence, Reason } from "@/lib/attendance/evidence";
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
 * Clock in and out on the phone (HR step 2, 2026-12-05). The press asks the
 * phone where it is, once, and the server decides how far to believe it —
 * the page never does. Answers the finger: the card turns at once, and the
 * page's fresh props replace it when the action has revalidated.
 */
export function ClockCard({
  slug,
  tz,
  state,
  today,
}: {
  slug: string;
  tz: string;
  state: ClockState;
  /** "09:00–14:00, 17:00–21:00", or null when they are not on the rota today. */
  today: string | null;
}) {
  const { t, locale } = useI18n();
  const T = t.attendance;
  const { toast } = useToast();
  const router = useRouter();
  const [open, setOpen] = useState(state.open);
  const [last, setLast] = useState(state.last);
  const [busy, setBusy] = useState<"locating" | "saving" | null>(null);
  const [notice, setNotice] = useState(false);

  const time = (iso: string) =>
    DateTime.fromISO(iso).setZone(tz).setLocale(locale === "ar" ? "ar-JO-u-nu-latn" : "en-GB").toFormat("HH:mm");
  const why = (reasons: Reason[]) =>
    reasons
      .filter((r) => r !== "network" && r !== "in_fence")
      .map((r) => T.reasons[r])
      .join(" · ");

  const press = async (noticeOk = false) => {
    const kind = open ? "out" : "in";
    setBusy("locating");
    const fix = await locate();
    setBusy("saving");
    const r = await clockAction(slug, { kind, fix, noticeOk });
    setBusy(null);
    if (r.error === "notice") return setNotice(true);
    if (r.error === "already_in" || r.error === "not_in") {
      toast(r.error === "already_in" ? T.alreadyIn : T.notInYet, "error");
      return router.refresh();
    }
    if (r.error === "off") return toast(T.off, "error");
    if (r.error || !r.at || !r.confidence) return toast(t.common.genericError, "error");
    setOpen(kind === "in");
    setLast({ kind, at: r.at, confidence: r.confidence, reasons: r.reasons ?? [] });
    if (r.confidence === "check") toast(T.sentForLook.replace("{why}", why(r.reasons ?? [])), "error");
    else toast(kind === "in" ? T.clockedIn : T.clockedOut);
    if (!fix) toast(T.noLocation, "error");
  };

  return (
    <Card>
      <div className="flex flex-wrap items-center gap-3 p-4" data-clock data-clock-state={open ? "in" : "out"}>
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
        <Button
          size="lg"
          variant={open ? "outline" : "primary"}
          onClick={() => press()}
          loading={busy !== null}
          className="w-full sm:w-auto"
          data-clock-button
        >
          {busy === "locating" ? <MapPin className="h-4 w-4" /> : open ? <LogOut className="h-4 w-4" /> : <LogIn className="h-4 w-4" />}
          {busy === "locating" ? T.locating : open ? T.clockOut : T.clockIn}
        </Button>
      </div>

      <Modal
        open={notice}
        onClose={() => setNotice(false)}
        title={T.noticeTitle}
        footer={
          <Button
            onClick={() => {
              setNotice(false);
              void press(true);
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
    </Card>
  );
}
