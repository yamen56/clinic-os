import { DateTime } from "luxon";
import type { PoolClient } from "pg";
import { effectiveHours, rangesForDay, hmToMin, withinWindow, DAY_KEYS, type WeeklyHours } from "./hours";
import { freeRoom, loadActiveRooms, suitableRoomsForAll, type Room } from "./rooms";

/** `roomId` is the room the slot would take — null when rooms do not limit this booking. */
export type SlotResult = { startISO: string; doctorMemberId: string | null; roomId: string | null };

type Candidate = { id: string | null; working_hours: WeeklyHours | null; default_room_id?: string | null };
type Busy = { doctor_member_id: string | null; room_id: string | null; starts_at: Date; ends_at: Date };
type RotaDay = { kind: "work" | "off"; ranges: [string, string][] };

type Inputs = {
  durMin: number;
  bufMin: number;
  candidates: Candidate[];
  useUnassigned: boolean;
  busy: Busy[];
  /** Rooms that can host the service. Empty = rooms do not limit it. */
  rooms: Room[];
  /** Each candidate doctor's days off in the window (0124), as inclusive yyyy-MM-dd ranges. */
  off: Map<string, [string, string][]>;
  /**
   * The rota (HR, 0136) for each candidate doctor: member id → yyyy-MM-dd →
   * that day's hours instead of the usual week, or off. Empty unless the
   * clinic has the HR module.
   */
  rota: Map<string, Map<string, RotaDay>>;
  /**
   * When the services may be booked online (0129): the weekly times all of them
   * allow, and the first and last day. Null where nothing narrows it, and always
   * null for the desk, which books whenever the clinic is open.
   */
  window: WeeklyHours | null;
  firstDay: string | null;
  lastDay: string | null;
};

export type AvailabilityOpts = {
  clinicId: string;
  tz: string;
  clinicHours: WeeklyHours;
  blockedDates: string[];
  serviceId: string;
  /**
   * The visit's further services (migration 0106). The slot is then as long as
   * all of them together, takes the longest of their buffers, and is offered
   * only with a doctor and a room that suit every one. Left out, nothing here
   * differs from one service.
   */
  extraServiceIds?: string[];
  doctorMemberId: string | null; // null = any doctor
  minNoticeMin: number;
  granularityMin: number;
  linkDoctorIds: string[]; // link restriction; empty = every doctor
  /**
   * A visit to leave out of the busy scan: the one being moved (migration
   * 0115). Without it a patient moving their 10:00 to 10:30 is told the doctor
   * is busy, with them.
   */
  excludeAppointmentId?: string | null;
  /**
   * A booking the patient makes themselves (the booking page, moving their own
   * visit): each service's online times apply (0129). Left out — the desk, the
   * calendar — a service is bookable whenever the clinic and doctor are open.
   */
  online?: boolean;
};

/**
 * The three reads a free/busy scan needs, done once for a whole window.
 *
 * Split out because the calendar strip asks about thirty days at a time. Doing
 * this per day would be ninety round trips on one connection — node-pg
 * serialises them, so it is ninety latencies in a row — for data that does not
 * change between days.
 */
async function loadInputs(
  c: PoolClient,
  opts: AvailabilityOpts,
  fromUTC: string,
  toUTC: string
): Promise<Inputs | null> {
  const { clinicId, serviceId } = opts;

  const serviceIds = [...new Set([serviceId, ...(opts.extraServiceIds ?? [])])];
  const services = (
    await c.query(
      `select id, duration_min, buffer_after_min, location_kind, online_hours,
              online_from::text as online_from, online_until::text as online_until
         from services
        where id = any($1::uuid[]) and clinic_id = $2 and active`,
      [serviceIds, clinicId]
    )
  ).rows as {
    id: string;
    duration_min: number;
    buffer_after_min: number;
    location_kind: string | null;
    online_hours: WeeklyHours | null;
    online_from: string | null;
    online_until: string | null;
  }[];
  // Every one of them, or nothing: a visit cannot be offered for half of what was asked.
  if (services.length !== serviceIds.length) return null;

  /*
    Booked by the patient, each service keeps to its own online times (0129).
    Several in one visit: the times every one of them allows, between the latest
    first day and the earliest last day.
  */
  let window: WeeklyHours | null = null;
  let firstDay: string | null = null;
  let lastDay: string | null = null;
  if (opts.online) {
    for (const s of services) {
      if (s.online_hours) {
        const own: WeeklyHours = Object.fromEntries(DAY_KEYS.map((d) => [d, s.online_hours![d] ?? []]));
        window = window ? withinWindow(window, own) : own;
      }
      if (s.online_from && (!firstDay || s.online_from > firstDay)) firstDay = s.online_from;
      if (s.online_until && (!lastDay || s.online_until < lastDay)) lastDay = s.online_until;
    }
  }

  // Candidate doctors: explicit > link restriction > doctors assigned to the service > any active doctor
  let doctors: { id: string; working_hours: WeeklyHours | null; default_room_id: string | null }[];
  /*
    The patient's own pick, else whoever the link names. A link naming several
    is the same restriction as a link naming one, only wider — so both take the
    same branch, and as before the restriction stands in for the service's own
    doctor assignment rather than being intersected with it.
  */
  const restricted = opts.doctorMemberId ? [opts.doctorMemberId] : opts.linkDoctorIds;
  if (restricted.length) {
    doctors = (
      await c.query(
        `select id, working_hours, default_room_id from clinic_members
          where id = any($1::uuid[]) and clinic_id = $2 and role = 'doctor' and active
          order by created_at`,
        [restricted, clinicId]
      )
    ).rows;
  } else {
    /*
      A doctor who does every service asked for: for each one, either it names
      its doctors and this is one of them, or it names nobody and anyone will
      do. With one service this is the rule it always was.
    */
    doctors = (
      await c.query(
        `select cm.id, cm.working_hours, cm.default_room_id from clinic_members cm
         where cm.clinic_id = $1 and cm.role = 'doctor' and cm.active
           and not exists (
             select 1 from unnest($2::uuid[]) as want(service_id)
              where exists (select 1 from service_doctors sd2 where sd2.service_id = want.service_id)
                and not exists (select 1 from service_doctors sd where sd.service_id = want.service_id and sd.member_id = cm.id))
         order by cm.created_at`,
        [clinicId, serviceIds]
      )
    ).rows;
  }
  // Clinic without doctors: fall back to a single unassigned column of clinic hours
  const useUnassigned = doctors.length === 0;

  const busy = (
    await c.query(
      `select doctor_member_id, room_id, starts_at, ends_at from appointments
       where clinic_id = $1 and status in ('pending_approval', 'scheduled', 'confirmed')
         and starts_at < $3 and ends_at > $2
         and ($4::uuid is null or id <> $4)`,
      [clinicId, fromUTC, toUTC, opts.excludeAppointmentId ?? null]
    )
  ).rows as Busy[];

  // A slot needs a free room as well as a free doctor — when rooms limit these
  // services at all (see suitableRooms).
  const rooms = suitableRoomsForAll(await loadActiveRooms(c, clinicId), services);

  /*
    The doctors' days off (0124), for the window in the clinic's own dates. A
    doctor away on a day offers nothing that day; the others still do.
  */
  const off = new Map<string, [string, string][]>();
  if (doctors.length) {
    const fromDay = DateTime.fromISO(fromUTC).setZone(opts.tz).toISODate();
    const toDay = DateTime.fromISO(toUTC).setZone(opts.tz).toISODate();
    const rows = (
      await c.query(
        `select member_id, starts_on::text as starts_on, ends_on::text as ends_on from doctor_time_off
          where clinic_id = $1 and member_id = any($2::uuid[]) and ends_on >= $3::date and starts_on <= $4::date`,
        [clinicId, doctors.map((d) => d.id), fromDay, toDay]
      )
    ).rows as { member_id: string; starts_on: string; ends_on: string }[];
    for (const r of rows) off.set(r.member_id, [...(off.get(r.member_id) ?? []), [r.starts_on, r.ends_on]]);
  }

  /*
    The rota (HR, 0136): a doctor given different hours on a date is bookable
    then and only then; one marked off that day is not bookable at all. Read
    only while the clinic has the module — switched off, its rows stay and the
    usual week decides again. The licence test is written out rather than
    imported from lib/features, which the worker's copy of this file cannot
    reach (worker/features.ts mirrors it).
  */
  const rota = new Map<string, Map<string, RotaDay>>();
  if (doctors.length) {
    const fromDay = DateTime.fromISO(fromUTC).setZone(opts.tz).toISODate();
    const toDay = DateTime.fromISO(toUTC).setZone(opts.tz).toISODate();
    const rows = (
      await c.query(
        `select r.member_id, r.on_date::text as on_date, r.kind, r.ranges
           from rota_days r join clinics cl on cl.id = r.clinic_id
          where r.clinic_id = $1 and r.member_id = any($2::uuid[]) and r.kind in ('work', 'off')
            and r.on_date between $3::date and $4::date
            and coalesce((cl.features->>'hr')::boolean, false)`,
        [clinicId, doctors.map((d) => d.id), fromDay, toDay]
      )
    ).rows as { member_id: string; on_date: string; kind: "work" | "off"; ranges: [string, string][] }[];
    for (const r of rows) {
      const days = rota.get(r.member_id) ?? new Map<string, RotaDay>();
      days.set(r.on_date, { kind: r.kind, ranges: Array.isArray(r.ranges) ? r.ranges : [] });
      rota.set(r.member_id, days);
    }
  }

  return {
    durMin: services.reduce((n, s) => n + Number(s.duration_min), 0),
    bufMin: Math.max(...services.map((s) => Number(s.buffer_after_min) || 0)),
    candidates: useUnassigned ? [{ id: null, working_hours: null }] : doctors,
    useUnassigned,
    busy,
    rooms,
    off,
    rota,
    window,
    firstDay,
    lastDay,
  };
}

/** Whether a yyyy-MM-dd day falls inside any of these inclusive ranges. */
export function isOffOn(ranges: [string, string][] | undefined, dayISO: string): boolean {
  return !!ranges?.some(([from, to]) => from <= dayISO && dayISO <= to);
}

/** One clinic-local day, computed in memory from already-loaded inputs. */
function slotsForDay(
  day: DateTime,
  input: Inputs,
  opts: Pick<AvailabilityOpts, "clinicHours" | "blockedDates" | "granularityMin">,
  earliest: DateTime
): SlotResult[] {
  if (opts.blockedDates.includes(day.toISODate()!)) return [];

  const { durMin, bufMin, candidates, useUnassigned, busy, rooms, off, rota, window } = input;
  const dayKey = day.toISODate()!;
  // Outside the days a service is booked online (0129), nothing.
  if ((input.firstDay && dayKey < input.firstDay) || (input.lastDay && dayKey > input.lastDay)) return [];
  const dayStart = day.startOf("day");
  const results: SlotResult[] = [];
  const seen = new Set<string>();
  /*
    A clinic with no doctors used to have a capacity of one: any overlap was a
    conflict. With rooms the rooms are the capacity — two rooms, two patients
    at ten o'clock — so the any-overlap rule only stands when rooms do not
    limit this service.
  */
  const roomsAreCapacity = useUnassigned && rooms.length > 0;

  for (const doc of candidates) {
    if (doc.id && isOffOn(off.get(doc.id), dayKey)) continue;
    // The rota's word for this date, when there is one: off, or these hours (still inside the clinic's).
    const rotaDay = doc.id ? rota.get(doc.id)?.get(dayKey) : undefined;
    if (rotaDay?.kind === "off") continue;
    const open_ = rotaDay
      ? effectiveHours(opts.clinicHours, { [DAY_KEYS[day.weekday % 7]]: rotaDay.ranges })
      : effectiveHours(opts.clinicHours, doc.working_hours);
    // A whole visit inside the service's online times, not only its start.
    const hours = window ? withinWindow(open_, window) : open_;
    for (const [open, close] of rangesForDay(hours, day)) {
      let cursor = dayStart.plus({ minutes: hmToMin(open) });
      const rangeEnd = dayStart.plus({ minutes: hmToMin(close) });
      while (cursor.plus({ minutes: durMin }) <= rangeEnd) {
        const slotEnd = cursor.plus({ minutes: durMin + bufMin });
        const key = cursor.toISO()!;
        if (cursor >= earliest && !seen.has(key)) {
          const conflict =
            !roomsAreCapacity &&
            busy.some((b) => {
              if (!useUnassigned && b.doctor_member_id && b.doctor_member_id !== doc.id) return false;
              if (!useUnassigned && !b.doctor_member_id) return false;
              const bs = DateTime.fromJSDate(new Date(b.starts_at));
              const be = DateTime.fromJSDate(new Date(b.ends_at));
              return cursor.toUTC() < be && slotEnd.toUTC() > bs;
            });
          const roomId = conflict || !rooms.length
            ? null
            : freeRoom(rooms, busy, cursor.toMillis(), slotEnd.toMillis(), [doc.default_room_id]);
          if (!conflict && (!rooms.length || roomId)) {
            seen.add(key);
            results.push({ startISO: cursor.toUTC().toISO()!, doctorMemberId: doc.id, roomId });
          }
        }
        cursor = cursor.plus({ minutes: opts.granularityMin });
      }
    }
  }
  results.sort((a, b) => a.startISO.localeCompare(b.startISO));
  return results;
}

/**
 * Availability engine for a booking link:
 * clinic/doctor working hours − blocked dates − existing appointments − buffers,
 * respecting min notice, max days ahead, and slot granularity.
 */
export async function computeSlots(
  c: PoolClient,
  opts: AvailabilityOpts & { dateISO: string }
): Promise<SlotResult[]> {
  const day = DateTime.fromISO(opts.dateISO, { zone: opts.tz });
  if (!day.isValid) return [];
  const dayStart = day.startOf("day");
  const input = await loadInputs(
    c,
    opts,
    dayStart.toUTC().toISO()!,
    dayStart.plus({ days: 1 }).toUTC().toISO()!
  );
  if (!input) return [];
  const earliest = DateTime.now().setZone(opts.tz).plus({ minutes: opts.minNoticeMin });
  return slotsForDay(day, input, opts, earliest);
}

/**
 * How many slots each day in a window still has, in one pass.
 *
 * This is what turns the date strip from a row of identical buttons into a
 * calendar. Without it the patient taps a day, waits, reads "no available
 * times", and taps the next one — on a clinic that opens three days a week
 * that is the whole booking experience. The counts are cheap because the
 * expensive parts (service, doctors, the busy scan) are loaded once for the
 * whole window and every day after that is arithmetic.
 */
export async function computeDayCounts(
  c: PoolClient,
  opts: AvailabilityOpts & { fromISO: string; days: number }
): Promise<Record<string, number>> {
  const first = DateTime.fromISO(opts.fromISO, { zone: opts.tz });
  if (!first.isValid || opts.days < 1) return {};
  const span = Math.min(opts.days, 62);
  const start = first.startOf("day");
  const input = await loadInputs(
    c,
    opts,
    start.toUTC().toISO()!,
    start.plus({ days: span }).toUTC().toISO()!
  );
  if (!input) return {};

  const earliest = DateTime.now().setZone(opts.tz).plus({ minutes: opts.minNoticeMin });
  const counts: Record<string, number> = {};
  for (let i = 0; i < span; i++) {
    const day = start.plus({ days: i });
    counts[day.toISODate()!] = slotsForDay(day, input, opts, earliest).length;
  }
  return counts;
}
