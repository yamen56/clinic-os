import type { PoolClient } from "pg";
import { bounds, fill, type Period, type SeriesPoint } from "./period";
import { AHEAD, ATTENDED } from "./sql";
import type { Count } from "./appointments";

/**
 * The clinic's patients over a period: who is new, who came, who came back,
 * where new people hear of the clinic, who they are, and who is drifting away.
 *
 *   new files     patient files opened in the period — the same count the
 *                 dashboard, the branches table and the weekly alert use
 *   first visits  people whose first visit ever fell in the period
 *   seen          different people who came in the period
 *   returning     of those, people who had come before it (or arrived with
 *                 history from an import)
 *   slipping away came at least once, nothing in the last 180 days and
 *                 nothing booked — a fact about today, whatever the period
 *
 * `doctorId` reads it as one doctor's patients ("My work"): seen by them, new
 * to them, back to them.
 */

export type PatientsReport = {
  newFiles: number;
  newFilesPrev: number;
  firstVisits: number;
  seen: number;
  seenPrev: number;
  returning: number;
  slipping: number;
  /** Became "slipping away" in the last 30 days: the ones still worth a call. */
  slippingRecent: number;
  series: SeriesPoint[];
  /** Where new patients said they heard of the clinic (0128). `amount` only for a member who sees the money. */
  sources: { key: string; n: number; amount: number | null }[];
  /** Whether the clinic has ever asked — until it has, the card says how to start. */
  anyAsked: boolean;
  ages: Count[];
  genders: Count[];
  recalls: { due: number; kept: number };
};

const AGE_ORDER = ["child", "teen", "18", "30", "45", "60", "unknown"];

export async function patientsReport(
  c: PoolClient,
  args: { clinicId: string; tz: string; period: Period; money: boolean; doctorId?: string | null }
): Promise<PatientsReport> {
  const { clinicId, tz, period } = args;
  const b = bounds(period);
  const doc = args.doctorId ?? null;

  const [files] = (
    await c.query(
      `select count(*) filter (where p.created_at >= $2 and p.created_at < $3)::int as cur,
              count(*) filter (where p.created_at >= $4 and p.created_at < $5)::int as prev
         from patients p
        where p.clinic_id = $1 and p.merged_into is null
          and p.created_at >= least($2::timestamptz, $4::timestamptz) and p.created_at < $3`,
      [clinicId, b.from, b.to, b.prevFrom, b.prevTo]
    )
  ).rows;

  /*
    Who came, and whether they had come before. "Before" is a first visit
    ahead of the period — or, for a file imported with its history, having
    been the clinic's patient before the system was: their first visit here
    is not their first visit.
  */
  const [seen] = (
    await c.query(
      `with firsts as (
         select a.patient_id, min(a.starts_at) as first_at
           from appointments a
          where a.clinic_id = $1 and ${ATTENDED("a")} and ($6::uuid is null or a.doctor_member_id = $6)
          group by 1
       ),
       v as (
         select distinct a.patient_id,
                (a.starts_at >= $2 and a.starts_at < $3) as cur,
                (a.starts_at >= $4 and a.starts_at < $5) as prv
           from appointments a
          where a.clinic_id = $1 and ${ATTENDED("a")} and a.starts_at >= least($2::timestamptz, $4::timestamptz) and a.starts_at < $3
            and ($6::uuid is null or a.doctor_member_id = $6)
       )
       select (select count(distinct patient_id) from v where cur)::int as seen,
              (select count(distinct patient_id) from v where prv)::int as seen_prev,
              (select count(*) from firsts f where f.first_at >= $2 and f.first_at < $3)::int as first_visits,
              (select count(distinct v.patient_id)
                 from v
                 join patients p on p.id = v.patient_id
                 left join firsts f on f.patient_id = v.patient_id
                where v.cur and (f.first_at < $2 or (p.import_batch_id is not null and p.created_at < $2)))::int as returning`,
      [clinicId, b.from, b.to, b.prevFrom, b.prevTo, doc]
    )
  ).rows;

  const [slip] = (
    await c.query(
      `with last_seen as (
         select a.patient_id, max(a.starts_at) as last_at
           from appointments a
          where a.clinic_id = $1 and ${ATTENDED("a")} and ($2::uuid is null or a.doctor_member_id = $2)
          group by 1
       ),
       x as (
         select greatest(s.last_at, case when $2::uuid is null then p.last_visit_at end) as last_at
           from patients p
           left join last_seen s on s.patient_id = p.id
          where p.clinic_id = $1 and p.merged_into is null and p.status <> 'archived'
            and ($2::uuid is null or s.patient_id is not null)
            and not exists (select 1 from appointments b where b.clinic_id = $1 and b.patient_id = p.id and ${AHEAD("b")})
       )
       select count(*) filter (where last_at < now() - interval '180 days')::int as now_n,
              count(*) filter (where last_at >= now() - interval '210 days' and last_at < now() - interval '180 days')::int as recent_n
         from x where last_at is not null`,
      [clinicId, doc]
    )
  ).rows;

  const series = doc
    ? []
    : ((
        await c.query(
          `select to_char(date_trunc($4::text, p.created_at at time zone $5), 'YYYY-MM-DD') as bucket, count(*)::float8 as amount
             from patients p
            where p.clinic_id = $1 and p.merged_into is null and p.created_at >= $2 and p.created_at < $3
            group by 1`,
          [clinicId, b.from, b.to, period.bucket, tz]
        )
      ).rows as SeriesPoint[]);

  /*
    Where patients come from (0128) — moved here from the money page with the
    reports. New patients in the period by their answer to "how did you hear
    about us"; and, for a member who may see the money, what patients from each
    source paid in the period, a cancelled invoice's payments left out.
  */
  let sources: PatientsReport["sources"] = [];
  let anyAsked = false;
  if (!doc) {
    sources = (
      await c.query(
        args.money
          ? `with joined as (
               select coalesce(p.referral_source, '') as k, count(*)::int as n from patients p
                where p.clinic_id = $1 and p.merged_into is null and p.created_at >= $2 and p.created_at < $3
                group by 1),
             paid as (
               select coalesce(pt.referral_source, '') as k, sum(pay.amount)::float8 as amount
                 from payments pay
                 join invoices v on v.id = pay.invoice_id and v.status <> 'void'
                 join patients pt on pt.id = pay.patient_id
                where pay.clinic_id = $1 and pay.paid_at >= $2 and pay.paid_at < $3
                group by 1)
             select coalesce(j.k, m.k) as k, coalesce(j.n, 0) as n, coalesce(m.amount, 0)::float8 as amount
               from joined j full join paid m on m.k = j.k
              order by 3 desc, 2 desc`
          : `select coalesce(p.referral_source, '') as k, count(*)::int as n, null::float8 as amount from patients p
              where p.clinic_id = $1 and p.merged_into is null and p.created_at >= $2 and p.created_at < $3
              group by 1 order by 2 desc`,
        [clinicId, b.from, b.to]
      )
    )
      .rows.map((r) => ({ key: r.k as string, n: Number(r.n), amount: r.amount === null ? null : Number(r.amount) }))
      // The patients never asked are the answer's remainder, not a source: always last.
      .sort((x, y) => Number(x.key === "") - Number(y.key === ""));
    anyAsked = sources.some((s) => s.key !== "")
      ? true
      : !!(await c.query(`select 1 from patients where clinic_id = $1 and referral_source is not null limit 1`, [clinicId])).rowCount;
  }

  /* Who came in the period, by age band and sex — the people in the chair, not every file ever opened. */
  const mix = (
    await c.query(
      `with who as (
         select distinct a.patient_id
           from appointments a
          where a.clinic_id = $1 and ${ATTENDED("a")} and a.starts_at >= $2 and a.starts_at < $3
            and ($4::uuid is null or a.doctor_member_id = $4)
       )
       select 'age' as dim,
              case when p.birth_date is null then 'unknown'
                   when age(p.birth_date) < interval '13 years' then 'child'
                   when age(p.birth_date) < interval '18 years' then 'teen'
                   when age(p.birth_date) < interval '30 years' then '18'
                   when age(p.birth_date) < interval '45 years' then '30'
                   when age(p.birth_date) < interval '60 years' then '45'
                   else '60' end as key,
              count(*)::int as n
         from who join patients p on p.id = who.patient_id
        group by 1, 2
       union all
       select 'gender', coalesce(p.gender, 'unknown'), count(*)::int
         from who join patients p on p.id = who.patient_id
        group by 1, 2`,
      [clinicId, b.from, b.to, doc]
    )
  ).rows;
  const ages = mix
    .filter((r) => r.dim === "age")
    .map((r) => ({ key: String(r.key), n: Number(r.n) }))
    .sort((x, y) => AGE_ORDER.indexOf(x.key) - AGE_ORDER.indexOf(y.key));
  const genders = mix
    .filter((r) => r.dim === "gender")
    .map((r) => ({ key: String(r.key), n: Number(r.n) }))
    .sort((x, y) => y.n - x.n);

  /*
    Recalls kept: visits whose "come back in N days" (the finish sheet, 0088)
    fell due in the period, and how many of those patients booked again by two
    weeks after the day — the desk's recall list working, or not.
  */
  const [rec] = (
    await c.query(
      `select count(*)::int as due,
              count(*) filter (where exists (
                select 1 from appointments b
                 where b.clinic_id = $1 and b.patient_id = a.patient_id and b.starts_at > a.starts_at
                   and b.status not in ('cancelled', 'no_show')
                   and b.created_at <= coalesce(a.finished_at, a.starts_at) + make_interval(days => a.next_visit_days + 14)))::int as kept
         from appointments a
        where a.clinic_id = $1 and a.status = 'completed' and a.next_visit_days is not null
          and coalesce(a.finished_at, a.starts_at) + make_interval(days => a.next_visit_days) >= $2
          and coalesce(a.finished_at, a.starts_at) + make_interval(days => a.next_visit_days) < least($3::timestamptz, now())
          and ($4::uuid is null or a.doctor_member_id = $4)`,
      [clinicId, b.from, b.to, doc]
    )
  ).rows;

  return {
    newFiles: files.cur,
    newFilesPrev: files.prev,
    firstVisits: seen.first_visits,
    seen: seen.seen,
    seenPrev: seen.seen_prev,
    returning: seen.returning,
    slipping: slip.now_n,
    slippingRecent: slip.recent_n,
    series: doc ? [] : fill(period, series.map((r) => ({ bucket: r.bucket, amount: Number(r.amount) }))),
    sources,
    anyAsked,
    ages,
    genders,
    recalls: { due: rec.due, kept: rec.kept },
  };
}
