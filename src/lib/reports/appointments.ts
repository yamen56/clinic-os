import type { PoolClient } from "pg";
import { bounds, fill, type Period, type SeriesPoint } from "./period";
import { ATTENDED, BOOKED, DECIDED } from "./sql";

/**
 * The diary over a period: what was booked, who came, who did not, who
 * cancelled, when the clinic is busy, where the bookings come from, and how
 * long people wait.
 *
 * Read by appointment time (`starts_at`), so a period is the visits that
 * fell in it — not the bookings made in it. A running month ends today, like
 * every report (lib/finance-analytics periodOf), so the 1st–15th is compared
 * with the 1st–15th.
 *
 * `doctorId` narrows every figure to one doctor's own diary, for "My work".
 * It only ever comes from the member's own session (lib/reports/access).
 */

export type Count = { key: string; n: number };

export type AppointmentsReport = {
  booked: number;
  bookedPrev: number;
  attended: number;
  attendedPrev: number;
  noShows: number;
  noShowsPrev: number;
  /** Attended or missed: what a no-show rate is out of. */
  decided: number;
  decidedPrev: number;
  cancelled: number;
  cancelledPrev: number;
  /** Everything on the diary in the period, cancelled included: what a cancel rate is out of. */
  all: number;
  allPrev: number;
  /** Attended visits, bucket by bucket. */
  series: SeriesPoint[];
  /** [weekday 0 = Sunday][hour 0–23] → visits on the diary. */
  heat: number[][];
  sources: Count[];
  cancelledBy: Count[];
  reasons: { label: string; n: number }[];
  board: {
    waitN: number;
    waitMin: number | null;
    roomN: number;
    roomMin: number | null;
    /** Arrived on time and seen: what "started late" is out of. */
    onTimeArrivals: number;
    lateStarts: number;
  };
  lead: Count[];
};

export async function appointmentsReport(
  c: PoolClient,
  args: { clinicId: string; tz: string; period: Period; doctorId?: string | null }
): Promise<AppointmentsReport> {
  const { clinicId, tz, period } = args;
  const b = bounds(period);
  const doc = args.doctorId ?? null;
  /* The period's rows, flagged now and before: one pass for both sides of every comparison. */
  const IN = `from appointments a
               where a.clinic_id = $1 and a.starts_at >= $2 and a.starts_at < $3
                 and ($4::uuid is null or a.doctor_member_id = $4)`;

  const [n] = (
    await c.query(
      `select count(*) filter (where cur and ${BOOKED("x")})::int as booked,
              count(*) filter (where prv and ${BOOKED("x")})::int as booked_prev,
              count(*) filter (where cur and ${ATTENDED("x")})::int as attended,
              count(*) filter (where prv and ${ATTENDED("x")})::int as attended_prev,
              count(*) filter (where cur and x.status = 'no_show')::int as no_shows,
              count(*) filter (where prv and x.status = 'no_show')::int as no_shows_prev,
              count(*) filter (where cur and ${DECIDED("x")})::int as decided,
              count(*) filter (where prv and ${DECIDED("x")})::int as decided_prev,
              count(*) filter (where cur and x.status = 'cancelled')::int as cancelled,
              count(*) filter (where prv and x.status = 'cancelled')::int as cancelled_prev,
              count(*) filter (where cur and x.status <> 'pending_approval')::int as all_n,
              count(*) filter (where prv and x.status <> 'pending_approval')::int as all_prev
         from (select a.status, a.starts_at,
                      (a.starts_at >= $2 and a.starts_at < $3) as cur,
                      (a.starts_at >= $5 and a.starts_at < $6) as prv
                 from appointments a
                where a.clinic_id = $1 and a.starts_at >= least($2::timestamptz, $5::timestamptz) and a.starts_at < $3
                  and ($4::uuid is null or a.doctor_member_id = $4)) x`,
      [clinicId, b.from, b.to, doc, b.prevFrom, b.prevTo]
    )
  ).rows;

  const series = (
    await c.query(
      `select to_char(date_trunc($5::text, a.starts_at at time zone $6), 'YYYY-MM-DD') as bucket, count(*)::float8 as amount
         ${IN} and ${ATTENDED("a")}
        group by 1`,
      [clinicId, b.from, b.to, doc, period.bucket, tz]
    )
  ).rows as SeriesPoint[];

  /* By the clinic's own clock: a visit at 00:30 in Amman is that day's, not the one before. */
  const heatRows = (
    await c.query(
      `select extract(dow from a.starts_at at time zone $5)::int as d, extract(hour from a.starts_at at time zone $5)::int as h,
              count(*)::int as n
         ${IN} and ${BOOKED("a")}
        group by 1, 2`,
      [clinicId, b.from, b.to, doc, tz]
    )
  ).rows;
  const heat = Array.from({ length: 7 }, () => Array<number>(24).fill(0));
  for (const r of heatRows) heat[Number(r.d)][Number(r.h)] = Number(r.n);

  /* A walk-in is booked by the desk, but it is not the desk's diary that brought them. */
  const sources = (
    await c.query(
      `select case when a.walk_in then 'walk_in' else coalesce(a.source, 'staff') end as key, count(*)::int as n
         ${IN} and a.status <> 'cancelled'
        group by 1 order by 2 desc`,
      [clinicId, b.from, b.to, doc]
    )
  ).rows as Count[];

  const cancelledBy = (
    await c.query(
      `select coalesce(a.cancelled_by, '') as key, count(*)::int as n
         ${IN} and a.status = 'cancelled'
        group by 1 order by 2 desc`,
      [clinicId, b.from, b.to, doc]
    )
  ).rows as Count[];

  /* The reasons people give, as they gave them: grouped by the words, the commonest first. */
  const reasons = (
    await c.query(
      `select min(btrim(a.cancel_reason)) as label, count(*)::int as n
         ${IN} and a.status = 'cancelled' and coalesce(btrim(a.cancel_reason), '') <> ''
        group by lower(btrim(a.cancel_reason)) order by 2 desc limit 5`,
      [clinicId, b.from, b.to, doc]
    )
  ).rows.map((r) => ({ label: String(r.label), n: Number(r.n) }));

  /*
    The waiting room, from the board's own stamps (0078): arrived → seen, and
    seen → finished. Medians, not averages — one patient left in the room over
    lunch would otherwise move the whole figure — and only plausible spans: a
    stamp pressed the next morning is a forgotten button, not a six-hour wait.
  */
  const [board] = (
    await c.query(
      `select count(*) filter (where w between 0 and 240)::int as wait_n,
              percentile_cont(0.5) within group (order by w) filter (where w between 0 and 240) as wait_min,
              count(*) filter (where r between 1 and 360)::int as room_n,
              percentile_cont(0.5) within group (order by r) filter (where r between 1 and 360) as room_min,
              count(*) filter (where arrived_at <= starts_at and seated_at is not null)::int as on_time,
              count(*) filter (where arrived_at <= starts_at and seated_at > starts_at + interval '15 minutes')::int as late
         from (select a.arrived_at, a.seated_at, a.starts_at,
                      extract(epoch from a.seated_at - a.arrived_at) / 60 as w,
                      extract(epoch from a.finished_at - a.seated_at) / 60 as r
                 ${IN} and a.status <> 'cancelled') x`,
      [clinicId, b.from, b.to, doc]
    )
  ).rows;

  /*
    How far ahead people book. Walk-ins and visits entered after the fact are
    left out — neither was booked ahead at all.
  */
  const lead = (
    await c.query(
      `select case when (a.starts_at at time zone $5)::date = (a.created_at at time zone $5)::date then 'same'
                   when a.starts_at - a.created_at < interval '3 days' then 'soon'
                   when a.starts_at - a.created_at < interval '8 days' then 'week'
                   when a.starts_at - a.created_at < interval '31 days' then 'month'
                   else 'later' end as key,
              count(*)::int as n
         ${IN} and ${BOOKED("a")} and not coalesce(a.walk_in, false) and a.created_at <= a.starts_at
        group by 1`,
      [clinicId, b.from, b.to, doc, tz]
    )
  ).rows as Count[];
  const order = ["same", "soon", "week", "month", "later"];
  lead.sort((x, y) => order.indexOf(x.key) - order.indexOf(y.key));

  return {
    booked: n.booked,
    bookedPrev: n.booked_prev,
    attended: n.attended,
    attendedPrev: n.attended_prev,
    noShows: n.no_shows,
    noShowsPrev: n.no_shows_prev,
    decided: n.decided,
    decidedPrev: n.decided_prev,
    cancelled: n.cancelled,
    cancelledPrev: n.cancelled_prev,
    all: n.all_n,
    allPrev: n.all_prev,
    series: fill(period, series.map((r) => ({ bucket: r.bucket, amount: Number(r.amount) }))),
    heat,
    sources: sources.map((r) => ({ key: r.key, n: Number(r.n) })),
    cancelledBy: cancelledBy.map((r) => ({ key: r.key, n: Number(r.n) })),
    reasons,
    board: {
      waitN: board.wait_n,
      waitMin: board.wait_min === null ? null : Number(board.wait_min),
      roomN: board.room_n,
      roomMin: board.room_min === null ? null : Number(board.room_min),
      onTimeArrivals: board.on_time,
      lateStarts: board.late,
    },
    lead: lead.map((r) => ({ key: r.key, n: Number(r.n) })),
  };
}
