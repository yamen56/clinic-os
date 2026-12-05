/**
 * Attendance settings (HR step 2, 2026-12-05): `clinics.attendance`.
 *
 * Off until an owner turns it on, and no way of clocking in chosen for them —
 * Yamen: "make it optional for the clinic owner and also it's optional if he
 * wants to use it from the first place". Pure, so the worker and the client
 * read the same defaults.
 */

/**
 * The ways a person can clock in:
 *   phone  on their own phone at the clinic (location + the clinic's internet);
 *   desk   the reception screen's code, scanned or typed on their phone;
 *   kiosk  their name and PIN on the reception screen itself.
 * The fingerprint device comes later, on the same punches.
 */
export const CLOCK_WAYS = ["phone", "desk", "kiosk"] as const;
export type ClockWay = (typeof CLOCK_WAYS)[number];

export const GRACE_CHOICES = [0, 5, 10, 15] as const;
export const RADIUS_CHOICES = [100, 150, 250, 500] as const;

export type AttendanceSettings = {
  on: boolean;
  ways: ClockWay[];
  /** Minutes late or early that are not counted. */
  graceMin: number;
  /** The clinic's position for the phone, and how far from it still counts as here. */
  lat: number | null;
  lng: number | null;
  radiusM: number;
  /** The extra safeguard: a photo with every clock-in. Off unless the owner turns it on. */
  photo: boolean;
};

export const DEFAULT_ATTENDANCE: AttendanceSettings = {
  on: false,
  ways: [],
  graceMin: 10,
  lat: null,
  lng: null,
  radiusM: 150,
  photo: false,
};

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

export function parseAttendance(raw: unknown): AttendanceSettings {
  const o = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const ways = Array.isArray(o.ways) ? o.ways.filter((w): w is ClockWay => (CLOCK_WAYS as readonly string[]).includes(w as string)) : [];
  const lat = num(o.lat);
  const lng = num(o.lng);
  const grace = num(o.graceMin);
  const radius = num(o.radiusM);
  return {
    on: o.on === true,
    ways: [...new Set(ways)],
    graceMin: grace !== null && grace >= 0 && grace <= 60 ? Math.round(grace) : DEFAULT_ATTENDANCE.graceMin,
    lat: lat !== null && Math.abs(lat) <= 90 ? lat : null,
    lng: lng !== null && Math.abs(lng) <= 180 ? lng : null,
    radiusM: radius !== null && radius >= 50 && radius <= 2000 ? Math.round(radius) : DEFAULT_ATTENDANCE.radiusM,
    photo: o.photo === true,
  };
}

/** Whether people can clock in at all: on, with at least one way chosen. */
export const clockingOpen = (s: AttendanceSettings) => s.on && s.ways.length > 0;

/** Whether a person's own phone has anything to do: its location, or typing the screen's code. */
export const phoneCanClock = (s: AttendanceSettings) => s.on && (s.ways.includes("phone") || s.ways.includes("desk"));

export type ClockMode = "auto" | "always" | "never";

/**
 * Whether this person is expected to clock in. By pay deal unless the owner
 * said otherwise: a percentage or a per-visit doctor is counted from the
 * visits they do; somebody on a salary, or with no deal written down, clocks in.
 */
export function mustClock(m: { clock_mode: ClockMode; commission_percent: unknown; on_call_fee: unknown }): boolean {
  if (m.clock_mode === "always") return true;
  if (m.clock_mode === "never") return false;
  return m.commission_percent == null && m.on_call_fee == null;
}
