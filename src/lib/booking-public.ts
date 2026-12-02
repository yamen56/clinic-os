import type { PoolClient } from "pg";
import { withSystem } from "./db";
import { featureSql, patientChangesSql } from "./features";
import { whiteLabelSql } from "./white-label";
import {
  loadBookingQuestions,
  toPublicQuestion,
  type BookingQuestion,
  type PublicQuestion,
} from "./booking-intake";

export type PublicLink = {
  link: {
    id: string;
    slug: string;
    /** The doctors this link offers. Empty = every active doctor. */
    doctor_member_ids: string[];
    service_ids: string[];
    min_notice_min: number;
    max_days_ahead: number;
    slot_granularity_min: number;
    approval_mode: "instant" | "approval";
    headline: string | null;
    headline_ar: string | null;
    intro: string | null;
    intro_ar: string | null;
    success_note: string | null;
    success_note_ar: string | null;
    show_prices: boolean;
    allow_any_doctor: boolean;
    consent_text: string | null;
    consent_text_ar: string | null;
    require_consent: boolean;
    /** Opt-in: hide the service step when the link resolves to exactly one. */
    skip_service_step: boolean;
    /**
     * Whether this link asks for a WhatsApp code before it books.
     *
     * On by default and for every existing link. Off is a decision the clinic
     * makes about one link — a front-desk page, a demo page — knowing the number
     * on the booking is then whatever was typed.
     */
    require_otp: boolean;
    /** Restrict to one section, picking up its future services. */
    section_id: string | null;
    /**
     * Whether a patient may book more than one service in one visit (0106).
     *
     * Off unless the clinic turned it on for this link. The routes read it from
     * here and never from the browser: a posted list of four services on a link
     * that does not allow it is refused.
     */
    allow_multiple_services: boolean;
    /** The page opens on a band in the clinic's colour; off, a plain white page (0107). */
    brand_header: boolean;
  };
  clinic: {
    id: string;
    name: string;
    name_ar: string | null;
    slug: string;
    logo_path: string | null;
    brand_color: string;
    address: string | null;
    address_ar: string | null;
    phone_e164: string | null;
    google_maps_url: string | null;
    timezone: string;
    default_locale: "ar" | "en";
    working_hours: Record<string, [string, string][]>;
    blocked_dates: string[];
    wa_connected: boolean;
    /*
      Both carried for the public page. `currency` because the price line used to
      print a literal "JOD" — wrong for any clinic that does not bill in dinars,
      not only for the workspace selling software. `vocabulary` because this is
      the one screen a prospective customer sees, and it was the one screen whose
      words could not be changed: the wizard imported the raw dictionaries.
    */
    currency: string;
    vocabulary: "medical" | "agency";
    /** What a patient may do with a visit from its own link (0115): the page offers "Already booked?" unless off. */
    patient_changes: "off" | "cancel" | "cancel_move";
    /** Clinic Pro's own branding (lib/white-label): no Clinicti credit or title. */
    white_label: boolean;
  };
  services: {
    id: string;
    name: string;
    name_ar: string | null;
    duration_min: number;
    price: string;
    color: string;
    /** 'online' swaps the address and the call button for a join link. */
    location_kind: "in_person" | "online";
    section_id: string | null;
    /** When it may be booked online (0129): the weekly times, null when whenever the clinic is open. */
    online_hours: Record<string, [string, string][]> | null;
    /** Its first and last bookable day, yyyy-MM-dd; null when open-ended. */
    online_from: string | null;
    online_until: string | null;
  }[];
  /**
   * The sections this link actually offers, in the clinic's order.
   *
   * Derived from the services above rather than queried, so a section whose
   * every service is hidden, deactivated or outside this link never shows up
   * as a card that leads to an empty screen. A trailing `id: null` entry
   * appears only when some offered service is unfiled.
   */
  sections: { id: string | null; name: string; name_ar: string | null }[];
  doctors: {
    id: string;
    name: string;
    title: string | null;
    specialty: string | null;
    /** Whether there is a face to show instead of an initial. */
    has_photo: boolean;
  }[];
  /** Everything the page renders. The mapping onto the patient file stays server-side. */
  questions: PublicQuestion[];
  /** The same rows with their mapping, for the code that writes the answers away. */
  rawQuestions: BookingQuestion[];
};

/** Loads everything the public booking page needs, or null if inactive/unknown. */
export async function loadPublicLink(bslug: string): Promise<PublicLink | null> {
  return withSystem(async (c: PoolClient) => {
    const link = (
      await c.query(
        `select bl.*, cl.id as clinic_id from booking_links bl
         join clinics cl on cl.id = bl.clinic_id
         where bl.slug = $1 and bl.active and cl.subscription_status <> 'suspended'
           -- The booking link is a plan module (lib/plans): off, the page says the link is not active.
           and ${featureSql("booking")}`,
        [bslug]
      )
    ).rows[0];
    if (!link) return null;

    const clinic = (
      await c.query(
        `select cl.id, cl.name, cl.name_ar, cl.slug, cl.logo_path, cl.brand_color, cl.address, cl.address_ar,
                cl.phone_e164, cl.google_maps_url, cl.timezone, cl.default_locale, cl.working_hours, cl.blocked_dates,
                cl.currency, cl.vocabulary, ${patientChangesSql()} as patient_changes, ${whiteLabelSql()} as white_label,
                coalesce(ws.status = 'connected', false) as wa_connected
         from clinics cl left join whatsapp_sessions ws on ws.clinic_id = cl.id
         where cl.id = $1`,
        [link.clinic_id]
      )
    ).rows[0];

    /*
      Two ways to narrow a link, and they are alternatives — the editor writes
      one and clears the other. Both are applied anyway: an older row that
      somehow carries both gets the intersection, which is the safe direction.
    */
    const params: unknown[] = [link.clinic_id];
    // "Today" for a service's online days is the clinic's today, not the server's.
    const clinicTz: string = clinic?.timezone || "Asia/Amman";
    const serviceFilter = (link.service_ids ?? []).length
      ? `and s.id = any($${params.push(link.service_ids)}::uuid[])`
      : "";
    const sectionFilter = link.section_id
      ? `and s.section_id = $${params.push(link.section_id)}::uuid`
      : "";
    const services = (
      await c.query(
        `select s.id, s.name, s.name_ar, s.duration_min, s.price, s.color, s.location_kind,
                s.section_id, sec.name as section_name, sec.name_ar as section_name_ar,
                s.online_hours, s.online_from::text as online_from, s.online_until::text as online_until
         from services s
         left join service_sections sec on sec.id = s.section_id
         where s.clinic_id = $1 and s.active and s.bookable_online ${serviceFilter} ${sectionFilter}
           -- A service booked online only for a while (0129) is listed while that while can still be booked:
           -- not once its last day has passed, nor before its first day is within the link's reach.
           and (s.online_until is null or s.online_until >= (now() at time zone $${params.push(clinicTz)})::date)
           and (s.online_from is null or s.online_from <= (now() at time zone $${params.length})::date + $${params.push(link.max_days_ahead)}::int)
         order by (s.section_id is null), sec.sort, sec.name, s.sort, s.name`,
        params
      )
    ).rows;

    // Distinct sections, in the order the services already arrived in.
    const sections: PublicLink["sections"] = [];
    for (const s of services) {
      if (!sections.some((x) => x.id === s.section_id)) {
        sections.push({
          id: s.section_id,
          name: s.section_name ?? "",
          name_ar: s.section_name_ar ?? null,
        });
      }
    }

    /*
      Whoever the link names, or everyone when it names nobody — the same
      "empty means all" rule `service_ids` has always used, so a link that
      never restricted doctors keeps offering the whole clinic.

      `avatar_path` is reduced to a boolean here on purpose: the path is a
      storage key, and this object is serialised into a public page.
    */
    const doctorIds: string[] = link.doctor_member_ids ?? [];
    const doctors = (
      await c.query(
        `select cm.id, u.full_name as name, cm.title, cm.specialty,
                (u.avatar_path is not null) as has_photo
         from clinic_members cm join users u on u.id = cm.user_id
         where cm.clinic_id = $1 and cm.role = 'doctor' and cm.active
           and (cardinality($2::uuid[]) = 0 or cm.id = any($2::uuid[]))
         order by u.full_name`,
        [link.clinic_id, doctorIds]
      )
    ).rows;

    const rawQuestions = await loadBookingQuestions(c, link.clinic_id, { linkId: link.id });

    return {
      link: {
        id: link.id,
        slug: link.slug,
        doctor_member_ids: doctorIds,
        service_ids: link.service_ids ?? [],
        min_notice_min: link.min_notice_min,
        max_days_ahead: link.max_days_ahead,
        slot_granularity_min: link.slot_granularity_min,
        approval_mode: link.approval_mode,
        headline: link.headline,
        headline_ar: link.headline_ar,
        intro: link.intro,
        intro_ar: link.intro_ar,
        success_note: link.success_note,
        success_note_ar: link.success_note_ar,
        show_prices: link.show_prices,
        allow_any_doctor: link.allow_any_doctor,
        consent_text: link.consent_text,
        consent_text_ar: link.consent_text_ar,
        require_consent: link.require_consent,
        skip_service_step: link.skip_service_step ?? false,
        section_id: link.section_id ?? null,
        /*
          `?? true`, and it matters more than the other fallbacks on this list.

          The query is `select bl.*`, but this object is built field by field and
          then cast `as PublicLink` — so a column that is not named here is
          silently absent, and the cast stops the compiler from saying so. For
          `require_otp` that absence reads as `undefined`, which `/start` would
          take as "this link does not verify": every booking page on the platform
          would have stopped asking for a code, quietly, with the types green.

          So the fallback is the safe direction rather than the tidy one. The
          column is NOT NULL DEFAULT true, so this can only fire if the field
          goes missing again.
        */
        require_otp: link.require_otp ?? true,
        // The safe direction again: missing reads as "one service", as it always was.
        allow_multiple_services: link.allow_multiple_services === true,
        // Missing reads as the band, which is how every link looked before the switch.
        brand_header: link.brand_header !== false,
      },
      clinic,
      services,
      sections,
      doctors,
      questions: rawQuestions.map(toPublicQuestion),
      rawQuestions,
    } as PublicLink;
  });
}

/**
 * The services a public request names, checked against what the link offers.
 *
 * `serviceId` may be repeated (`?serviceId=a&serviceId=b`) or posted as a list.
 * Every one has to be a service this link shows, each counts once, and more
 * than one is only accepted on a link that allows it — the page hides the
 * choice when it does not, but the page is not what is being trusted here.
 * Null when the request names none, a stranger's, or too many.
 */
export function linkServiceIds(data: PublicLink, raw: (string | null | undefined)[]): string[] | null {
  const ids: string[] = [];
  for (const x of raw) {
    if (typeof x !== "string" || !x) continue;
    if (!data.services.some((s) => s.id === x)) return null;
    if (!ids.includes(x)) ids.push(x);
  }
  if (!ids.length || ids.length > 8) return null;
  if (ids.length > 1 && !data.link.allow_multiple_services) return null;
  return ids;
}

/**
 * The caller's address, as observed by our own proxy.
 *
 * `X-Forwarded-For` is a chain, and only the entry the *closest* proxy appended
 * is trustworthy — everything to its left is whatever the client chose to send.
 * Reading the raw header made the rate-limit key attacker-controlled: sending a
 * different fake value each time produced a fresh bucket every request and the
 * limit never applied. Take the rightmost entry instead.
 */
export function clientIp(req: Request): string {
  const chain = req.headers.get("x-forwarded-for");
  if (!chain) return req.headers.get("x-real-ip")?.trim() || "local";
  const parts = chain.split(",").map((p) => p.trim()).filter(Boolean);
  return parts[parts.length - 1] || "local";
}

/**
 * Fixed-window rate limiter for public endpoints, counted **in this process**.
 *
 * Which means it is a floor per instance, not a fleet-wide limit: with N
 * replicas the real allowance is N times the number at the call site. That is
 * the right trade for the endpoints left on it — slots, days, logos, doctor
 * photos, PDF fetches — where the number is about shedding load, and a floor
 * per instance still sheds it without paying a database round trip on a read
 * path that runs constantly.
 *
 * It is the wrong trade wherever the number is a promise about the real world:
 * how many one-time codes a phone number may be sent, or how many guesses
 * somebody gets at one. Those moved to `rateLimitShared` in
 * lib/rate-limit-shared.ts, which counts once for the whole fleet.
 *
 * The test when adding a limit here: "what breaks if this number is quietly
 * multiplied by the replica count?" If the answer is worse than "more load
 * gets through", it belongs in the shared one.
 */
const buckets = new Map<string, { count: number; reset: number }>();
export function rateLimit(key: string, max: number, windowMs: number): boolean {
  const now = Date.now();
  // Fixed windows accumulate one bucket per key forever; public endpoints are
  // keyed by caller, so sweep expired entries rather than grow without bound.
  if (buckets.size > 5000) {
    for (const [k, v] of buckets) if (v.reset < now) buckets.delete(k);
  }
  const b = buckets.get(key);
  if (!b || b.reset < now) {
    buckets.set(key, { count: 1, reset: now + windowMs });
    return true;
  }
  b.count++;
  return b.count <= max;
}
