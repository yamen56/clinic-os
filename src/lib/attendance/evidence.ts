/**
 * How far a clock-in can be believed (HR step 2, 2026-12-05).
 *
 * Every punch is one of three: verified, likely, or check ("needs a look").
 * The owner is only ever shown the last. Pure: the server gathers the
 * signals, this decides, and the QA script asks it directly.
 *
 * The rules, for the phone:
 *   - A web page cannot tell a real GPS fix from a faked one, so location on
 *     its own is never "verified". With the clinic's own network as well, it is.
 *   - Inside the fence, or on the clinic's network: likely.
 *   - Outside the fence: needs a look — sent to the manager as a request rather
 *     than refused, because the phone may be wrong and the person may be right.
 *   - A fix too rough to place them (accuracy wider than the fence twice over)
 *     counts as no location.
 *   - The same phone clocking in two people in one day: needs a look, whatever
 *     else is true.
 */

export type Confidence = "verified" | "likely" | "check";

export type Reason =
  | "in_fence"
  | "outside_fence"
  | "network"
  | "no_location"
  | "rough_location"
  | "no_clinic_location"
  | "network_but_far"
  | "shared_device"
  | "auto_out"
  | "desk_code"
  | "screen_network"
  | "kiosk_pin"
  | "photo"
  | "no_photo";

/** Reasons that only say what went right: left out when telling somebody why a clock-in needs a look. */
export const GOOD_REASONS: ReadonlySet<Reason> = new Set<Reason>(["in_fence", "network", "desk_code", "screen_network", "photo"]);

export type Fix = { lat: number; lng: number; accuracy: number };

/** Metres between two points (haversine). */
export function distanceM(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const R = 6_371_000;
  const rad = (d: number) => (d * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return Math.round(2 * R * Math.asin(Math.min(1, Math.sqrt(h))));
}

export function cleanFix(raw: unknown): Fix | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const ok = (v: unknown) => typeof v === "number" && Number.isFinite(v);
  if (!ok(o.lat) || !ok(o.lng) || !ok(o.accuracy)) return null;
  const f = { lat: o.lat as number, lng: o.lng as number, accuracy: Math.max(0, o.accuracy as number) };
  if (Math.abs(f.lat) > 90 || Math.abs(f.lng) > 180) return null;
  return f;
}

export type PhoneSignals = {
  fix: Fix | null;
  clinic: { lat: number | null; lng: number | null; radiusM: number };
  /** The request came from one of the clinic's own addresses. */
  onNetwork: boolean;
  /** This phone already clocked somebody else in today. */
  sharedDevice: boolean;
  /** The owner asked for a photo with every clock-in, and whether one came. */
  photo?: { required: boolean; taken: boolean };
};

export type Judgement = { confidence: Confidence; reasons: Reason[]; distanceM: number | null };

export function judgePhone(s: PhoneSignals): Judgement {
  const reasons: Reason[] = [];
  let distance: number | null = null;
  let place: "in" | "out" | "unknown" = "unknown";

  if (s.clinic.lat === null || s.clinic.lng === null) {
    reasons.push("no_clinic_location");
  } else if (!s.fix) {
    reasons.push("no_location");
  } else {
    distance = distanceM(s.fix, { lat: s.clinic.lat, lng: s.clinic.lng });
    if (s.fix.accuracy > s.clinic.radiusM * 2) {
      reasons.push("rough_location");
    } else if (distance <= s.clinic.radiusM + Math.min(s.fix.accuracy, 50)) {
      // A fix's own error, up to 50 m, is given the benefit of the doubt.
      place = "in";
      reasons.push("in_fence");
    } else {
      place = "out";
      reasons.push("outside_fence");
    }
  }
  if (s.onNetwork) reasons.push(place === "out" ? "network_but_far" : "network");
  if (s.sharedDevice) reasons.push("shared_device");
  const noPhoto = photoReason(s.photo, reasons);

  let confidence: Confidence;
  if (s.sharedDevice || place === "out" || noPhoto) confidence = "check";
  else if (place === "in" && s.onNetwork) confidence = "verified";
  else if (place === "in" || s.onNetwork) confidence = "likely";
  else confidence = "check";

  return { confidence, reasons, distanceM: distance };
}

/** Adds photo / no_photo; true when one was asked for and none came. */
function photoReason(p: { required: boolean; taken: boolean } | undefined, reasons: Reason[]): boolean {
  if (p?.taken) reasons.push("photo");
  if (p?.required && !p.taken) {
    reasons.push("no_photo");
    return true;
  }
  return false;
}

/**
 * The reception screen's code, scanned or typed on the person's phone. The
 * code proves they saw the screen within the last minute; a photo of it sent
 * to somebody at home would too, for those seconds — so it is verified only
 * when the phone is also on the clinic's internet (or the screen's own address).
 */
export function judgeDesk(s: { onNetwork: boolean; sharedDevice: boolean; photo?: { required: boolean; taken: boolean } }): Judgement {
  const reasons: Reason[] = ["desk_code"];
  if (s.onNetwork) reasons.push("screen_network");
  if (s.sharedDevice) reasons.push("shared_device");
  const noPhoto = photoReason(s.photo, reasons);
  const confidence: Confidence = s.sharedDevice || noPhoto ? "check" : s.onNetwork ? "verified" : "likely";
  return { confidence, reasons, distanceM: null };
}

/**
 * Name and PIN on the reception screen. The place is certain — the screen is
 * the clinic's — but a PIN can be shared, so it is likely; with a photo taken
 * at that moment, verified.
 */
export function judgeKiosk(s: { photo?: { required: boolean; taken: boolean } }): Judgement {
  const reasons: Reason[] = ["kiosk_pin"];
  const noPhoto = photoReason(s.photo, reasons);
  const confidence: Confidence = noPhoto ? "check" : s.photo?.taken ? "verified" : "likely";
  return { confidence, reasons, distanceM: null };
}
