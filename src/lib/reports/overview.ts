import type { PoolClient } from "pg";
import type { ReportAccess } from "./access";
import type { ReportTab } from "./tabs";
import { bounds, fill, type Period, type SeriesPoint } from "./period";
import { ATTENDED, DECIDED } from "./sql";

/**
 * One figure per report for the Overview: the number each area is opened
 * for, how it moved against the period before, and its shape. Light queries
 * of their own rather than the whole reports — the Overview is a glance, and
 * a glance that ran every report would be the slowest page in the product.
 */

export type Headline = {
  tab: ReportTab;
  value: number;
  prev: number | null;
  /** Money is formatted with the currency; a count is a whole number. */
  money?: boolean;
  /** Filled into the card's small line. */
  vars?: Record<string, string | number>;
  series?: number[];
};

export async function headlines(
  c: PoolClient,
  args: { clinicId: string; tz: string; period: Period; ra: ReportAccess }
): Promise<Headline[]> {
  const { clinicId, tz, period, ra } = args;
  const b = bounds(period);
  const has = (t: ReportTab) => ra.tabs.includes(t);
  const out: Headline[] = [];
  const shape = (rows: SeriesPoint[]) =>
    fill(period, rows.map((r) => ({ bucket: r.bucket, amount: Number(r.amount) }))).map((p) => p.amount);

  if (has("appointments")) {
    const [n] = (
      await c.query(
        `select count(*) filter (where cur and ${ATTENDED("x")})::int as attended,
                count(*) filter (where prv and ${ATTENDED("x")})::int as attended_prev,
                count(*) filter (where cur and x.status = 'no_show')::int as missed,
                count(*) filter (where cur and ${DECIDED("x")})::int as decided
           from (select a.status, a.starts_at, (a.starts_at >= $2 and a.starts_at < $3) as cur, (a.starts_at >= $4 and a.starts_at < $5) as prv
                   from appointments a
                  where a.clinic_id = $1 and a.starts_at >= least($2::timestamptz, $4::timestamptz) and a.starts_at < $3) x`,
        [clinicId, b.from, b.to, b.prevFrom, b.prevTo]
      )
    ).rows;
    const series = (
      await c.query(
        `select to_char(date_trunc($4::text, a.starts_at at time zone $5), 'YYYY-MM-DD') as bucket, count(*)::float8 as amount
           from appointments a where a.clinic_id = $1 and a.starts_at >= $2 and a.starts_at < $3 and ${ATTENDED("a")}
          group by 1`,
        [clinicId, b.from, b.to, period.bucket, tz]
      )
    ).rows as SeriesPoint[];
    out.push({
      tab: "appointments",
      value: n.attended,
      prev: period.compare ? n.attended_prev : null,
      vars: { pct: n.decided > 0 ? Math.round((n.missed / n.decided) * 100) : 0 },
      series: shape(series),
    });

    const [p] = (
      await c.query(
        `select count(*) filter (where created_at >= $2 and created_at < $3)::int as cur,
                count(*) filter (where created_at >= $4 and created_at < $5)::int as prev
           from patients where clinic_id = $1 and merged_into is null
            and created_at >= least($2::timestamptz, $4::timestamptz) and created_at < $3`,
        [clinicId, b.from, b.to, b.prevFrom, b.prevTo]
      )
    ).rows;
    const pSeries = (
      await c.query(
        `select to_char(date_trunc($4::text, created_at at time zone $5), 'YYYY-MM-DD') as bucket, count(*)::float8 as amount
           from patients where clinic_id = $1 and merged_into is null and created_at >= $2 and created_at < $3
          group by 1`,
        [clinicId, b.from, b.to, period.bucket, tz]
      )
    ).rows as SeriesPoint[];
    out.push({ tab: "patients", value: p.cur, prev: period.compare ? p.prev : null, series: shape(pSeries) });
  }

  if (has("treatments")) {
    const [t] = (
      await c.query(
        `select count(distinct coalesce(m.group_id, m.id)) filter (where m.done_at >= $2 and m.done_at < $3)::int as cur,
                count(distinct coalesce(m.group_id, m.id)) filter (where m.done_at >= $4 and m.done_at < $5)::int as prev
           from chart_marks m
          where m.clinic_id = $1 and m.kind = 'procedure' and m.status = 'done' and m.voided_at is null
            and m.done_at >= least($2::timestamptz, $4::timestamptz) and m.done_at < $3`,
        [clinicId, b.from, b.to, b.prevFrom, b.prevTo]
      )
    ).rows;
    out.push({ tab: "treatments", value: t.cur, prev: period.compare ? t.prev : null });
  }

  if (has("money")) {
    const PAID = `from payments p join invoices v on v.id = p.invoice_id and v.status <> 'void' where p.clinic_id = $1`;
    const [m] = (
      await c.query(
        `select coalesce(sum(p.amount) filter (where p.paid_at >= $2 and p.paid_at < $3), 0)::float8 as cur,
                coalesce(sum(p.amount) filter (where p.paid_at >= $4 and p.paid_at < $5), 0)::float8 as prev
           ${PAID} and p.paid_at >= least($2::timestamptz, $4::timestamptz) and p.paid_at < $3`,
        [clinicId, b.from, b.to, b.prevFrom, b.prevTo]
      )
    ).rows;
    const mSeries = (
      await c.query(
        `select to_char(date_trunc($4::text, p.paid_at at time zone $5), 'YYYY-MM-DD') as bucket, sum(p.amount)::float8 as amount
           ${PAID} and p.paid_at >= $2 and p.paid_at < $3 group by 1`,
        [clinicId, b.from, b.to, period.bucket, tz]
      )
    ).rows as SeriesPoint[];
    out.push({ tab: "money", value: Number(m.cur), prev: period.compare ? Number(m.prev) : null, money: true, series: shape(mSeries) });
  }

  if (has("team")) {
    /* The busiest doctor of the period, by visits attended. */
    const [d] = (
      await c.query(
        `select u.full_name as name, count(*)::int as n,
                (select count(distinct a2.doctor_member_id) from appointments a2
                  where a2.clinic_id = $1 and a2.starts_at >= $2 and a2.starts_at < $3 and ${ATTENDED("a2")})::int as doctors
           from appointments a
           join clinic_members cm on cm.id = a.doctor_member_id
           join users u on u.id = cm.user_id
          where a.clinic_id = $1 and a.starts_at >= $2 and a.starts_at < $3 and ${ATTENDED("a")}
          group by u.full_name order by 2 desc limit 1`,
        [clinicId, b.from, b.to]
      )
    ).rows;
    out.push({ tab: "team", value: d ? d.doctors : 0, prev: null, vars: d ? { name: d.name, n: d.n } : undefined });
  }

  if (has("messages")) {
    const [w] = (
      await c.query(
        `select count(*) filter (where cur and status in ('sent', 'delivered', 'read'))::int as sent,
                count(*) filter (where prv and status in ('sent', 'delivered', 'read'))::int as sent_prev,
                count(*) filter (where cur and status in ('delivered', 'read'))::int as delivered
           from (select m.status, (m.created_at >= $2 and m.created_at < $3) as cur, (m.created_at >= $4 and m.created_at < $5) as prv
                   from messages m
                  where m.clinic_id = $1 and m.direction = 'out'
                    and m.created_at >= least($2::timestamptz, $4::timestamptz) and m.created_at < $3) x`,
        [clinicId, b.from, b.to, b.prevFrom, b.prevTo]
      )
    ).rows;
    out.push({
      tab: "messages",
      value: w.sent,
      prev: period.compare ? w.sent_prev : null,
      vars: { pct: w.sent > 0 ? Math.round((w.delivered / w.sent) * 100) : 0 },
    });
  }

  return out;
}
