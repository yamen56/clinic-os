"use client";

import { useEffect, useRef, useState } from "react";
import { Camera, RotateCcw } from "lucide-react";
import { useI18n } from "@/lib/i18n/client";
import { Modal } from "@/components/ui/modal";
import { Button } from "@/components/ui/button";

/**
 * The photo safeguard's camera (HR step 3a): the front camera, one picture,
 * shrunk to a small JPEG before it leaves the device — enough to see who it
 * is, nothing more. Used by the phone's clock-in and by the reception kiosk.
 */
export function SelfieCapture({
  open,
  onClose,
  onPhoto,
  hint,
}: {
  open: boolean;
  onClose: () => void;
  onPhoto: (dataUrl: string) => void;
  hint?: string;
}) {
  const { t } = useI18n();
  const T = t.attendance;
  const video = useRef<HTMLVideoElement>(null);
  const stream = useRef<MediaStream | null>(null);
  const [error, setError] = useState<"denied" | "none" | null>(null);
  const [shot, setShot] = useState<string | null>(null);

  const stop = () => {
    stream.current?.getTracks().forEach((x) => x.stop());
    stream.current = null;
  };

  useEffect(() => {
    if (!open || shot) return;
    let cancelled = false;
    (async () => {
      if (!navigator.mediaDevices?.getUserMedia) return setError("none");
      try {
        const s = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "user", width: { ideal: 640 } }, audio: false });
        if (cancelled) return s.getTracks().forEach((x) => x.stop());
        stream.current = s;
        if (video.current) video.current.srcObject = s;
        setError(null);
      } catch (e) {
        setError((e as DOMException)?.name === "NotAllowedError" ? "denied" : "none");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open, shot]);

  useEffect(() => {
    if (!open) {
      stop();
      setShot(null);
      setError(null);
    }
  }, [open]);
  useEffect(() => () => stop(), []);

  const capture = () => {
    const v = video.current;
    if (!v || !v.videoWidth) return;
    const scale = Math.min(1, 480 / Math.max(v.videoWidth, v.videoHeight));
    const c = document.createElement("canvas");
    c.width = Math.round(v.videoWidth * scale);
    c.height = Math.round(v.videoHeight * scale);
    c.getContext("2d")?.drawImage(v, 0, 0, c.width, c.height);
    stop();
    setShot(c.toDataURL("image/jpeg", 0.72));
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={T.selfieTitle}
      footer={
        shot ? (
          <>
            <Button variant="ghost" onClick={() => setShot(null)} data-selfie-retake>
              <RotateCcw className="h-4 w-4" />
              {T.retake}
            </Button>
            <Button onClick={() => onPhoto(shot)} data-selfie-use>
              {T.usePhoto}
            </Button>
          </>
        ) : (
          <Button onClick={capture} disabled={!!error} data-selfie-take>
            <Camera className="h-4 w-4" />
            {T.takePhoto}
          </Button>
        )
      }
    >
      <div className="grid gap-3" data-selfie>
        {hint && <p className="text-[0.8125rem] text-ink-500">{hint}</p>}
        {error ? (
          <p className="text-sm text-danger" data-selfie-error={error}>
            {error === "denied" ? T.cameraDenied : T.noCamera}
          </p>
        ) : shot ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={shot} alt="" className="mx-auto max-h-[50vh] rounded-ctl" />
        ) : (
          <video
            ref={(el) => {
              // The dialog may mount its body after the camera answered: hand the stream over either way.
              video.current = el;
              if (el && stream.current && el.srcObject !== stream.current) el.srcObject = stream.current;
            }}
            autoPlay playsInline muted className="mx-auto max-h-[50vh] w-full rounded-ctl bg-black object-contain -scale-x-100" />
        )}
      </div>
    </Modal>
  );
}
