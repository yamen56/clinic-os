import type { PoolClient } from "pg";
import { doctorsInvoiced } from "../finance-analytics";
import { bounds, type Period } from "./period";
import { diaryFill, fillPct } from "./diary";
import { ATTENDED, BOOKED, DECIDED } from "./sql";

/**
 * The team over a period: each doctor side by side, and the desk's work.
 *
 * Every doctor gets the same row, so the comparison is fair: visits on their
 * diary, who came, who did not, how many different people, how many were new
 * to the clinic, how long a visit takes in the room, how full the diary was,
 * and the treatments recorded in their name. What they billed is a money
 * figure and asked for only when the reader may see the money.
 *
 * The desk is people rather than doctors: bookings each person made, and —
 * with the money — the payments each person took.
 */

export type DoctorRow = {
  id: string;
  name: string;
  active: boolean;
  booked: number;
  attended: number;
  noShows: number;
  decided: number;
  patients: number;
  newPatients: number;
  roomMin: number | null;
  roomN: number;
  /** Whole percent, or null under ten working days. */
  fill: number | null;
  treatments: number;
  /** Billed under their name in the period; null unless the reader sees the money. */
  produced: number | null;
};

export type DeskRow = { id: string; name: string; bookings: number; payments: number | null; taken: number | null };

export type TeamReport = { doctors: DoctorRow[]; desk: DeskRow[] };

export async function teamReport(
  c: PoolClient,
  args: { clinicId: string; tz: string; period: Period; money: boolean }
): Promise<TeamReport> {
  const { clinicId, tz, period } = args;
  const b = bounds(period);

  const visits = (
    await c.query(
      `select a.doctor_member_id as id,
              count(*) filter (where ${BOOKED("a")})::int as booked,
              count(*) filter (where ${ATTENDED("a")})::int as attended,
              count(*) filter (where a.status = 'no_show')::int as no_shows,
              count(*) filter (where ${DECIDED("a")})::int as decided,
              count(distinct a.patient_id) filter (where ${ATTENDED("a")})::int as patients,
              percentile_cont(0.5) within group (order by extract(epoch from a.finished_at - a.seated_at) / 60)
                filter (where a.finished_at - a.seated_at between interval '1 minute' and interval '6 hours') as room_min,
              count(*) filter (where a.finished_at - a.seated_at between interval '1 minute' and interval '6 hours')::int as room_n
         from appointments a
        where a.clinic_id = $1 and a.starts_at >= $2 and a.starts_at < $3 and a.doctor_member_id is not null
        group by 1`,
      [clinicId, b.from, b.to]
    )
  ).rows;

  /* New to the clinic: their first visit ever was in the period, and it was with this doctor. */
  const firsts = (
    await c.query(
      `select f.doctor_member_id as id, count(*)::int as n
         from (select distinct on (a.patient_id) a.patient_id, a.doctor_member_id, a.starts_at
                 from appointments a
                where a.clinic_id = $1 and ${ATTENDED("a")}
                order by a.patient_id, a.starts_at) f
        where f.starts_at >= $2 and f.starts_at < $3 and f.doctor_member_id is not null
        group by 1`,
      [clinicId, b.from, b.to]
    )
  ).rows;

  const work = (
    await c.query(
      `select m.performed_by as id, count(distinct coalesce(m.group_id, m.id))::int as n
         from chart_marks m
        where m.clinic_id = $1 and m.kind = 'procedure' and m.status = 'done' and m.voided_at is null
          and m.done_at >= $2 and m.done_at < $3 and m.performed_by is not null
        group by 1`,
      [clinicId, b.from, b.to]
    )
  ).rows;

  const people = (
    await c.query(
      `select cm.id, u.full_name as name, cm.active
         from clinic_members cm join users u on u.id = cm.user_id
        where cm.clinic_id = $1 and cm.role = 'doctor'`,
      [clinicId]
    )
  ).rows;

  const fills = await diaryFill(c, { clinicId, tz, fromDay: b.fromDay, toDay: b.toDay });
  const produced = args.money ? await doctorsInvoiced(c, clinicId, b.from, b.to) : [];

  const byId = <T extends { id: string }>(rows: T[]) => new Map(rows.map((r) => [String(r.id), r]));
  const v = byId(visits as { id: string }[]) as Map<string, Record<string, unknown>>;
  const f = byId(firsts as { id: string }[]) as Map<string, Record<string, unknown>>;
  const w = byId(work as { id: string }[]) as Map<string, Record<string, unknown>>;
  const p = byId(produced);

  const doctors: DoctorRow[] = people
    .map((d) => {
      const id = String(d.id);
      const x = v.get(id);
      return {
        id,
        name: String(d.name),
        active: !!d.active,
        booked: Number(x?.booked ?? 0),
        attended: Number(x?.attended ?? 0),
        noShows: Number(x?.no_shows ?? 0),
        decided: Number(x?.decided ?? 0),
        patients: Number(x?.patients ?? 0),
        newPatients: Number(f.get(id)?.n ?? 0),
        roomMin: x?.room_min === null || x?.room_min === undefined ? null : Number(x.room_min),
        roomN: Number(x?.room_n ?? 0),
        fill: fillPct(fills.get(id)),
        treatments: Number(w.get(id)?.n ?? 0),
        produced: args.money ? (p.get(id)?.amount ?? 0) : null,
      };
    })
    // A doctor who has left and saw nobody in the period is not a row of zeros.
    .filter((d) => d.active || d.booked > 0 || d.treatments > 0 || (d.produced ?? 0) > 0)
    .sort((x, y) => y.attended - x.attended || x.name.localeCompare(y.name));

  /* The desk: bookings each person made in the period, wherever they are on the diary. */
  const bookings = (
    await c.query(
      `select u.id, u.full_name as name, count(*)::int as n
         from appointments a join users u on u.id = a.created_by
        where a.clinic_id = $1 and a.created_at >= $2 and a.created_at < $3 and coalesce(a.source, 'staff') = 'staff'
        group by 1, 2`,
      [clinicId, b.from, b.to]
    )
  ).rows;
  const taken = args.money
    ? (
        await c.query(
          `select u.id, u.full_name as name, count(*)::int as n, sum(p.amount)::float8 as amount
             from payments p
             join invoices v on v.id = p.invoice_id and v.status <> 'void'
             join users u on u.id = p.recorded_by
            where p.clinic_id = $1 and p.paid_at >= $2 and p.paid_at < $3
            group by 1, 2`,
          [clinicId, b.from, b.to]
        )
      ).rows
    : [];
  const desk = new Map<string, DeskRow>();
  for (const r of bookings) desk.set(String(r.id), { id: String(r.id), name: String(r.name), bookings: Number(r.n), payments: args.money ? 0 : null, taken: args.money ? 0 : null });
  for (const r of taken) {
    const row = desk.get(String(r.id)) ?? { id: String(r.id), name: String(r.name), bookings: 0, payments: 0, taken: 0 };
    row.payments = Number(r.n);
    row.taken = Number(r.amount);
    desk.set(row.id, row);
  }

  return {
    doctors,
    desk: [...desk.values()].sort((x, y) => y.bookings + (y.payments ?? 0) - (x.bookings + (x.payments ?? 0))).slice(0, 12),
  };
}
