import type { PoolClient } from "pg";
import { unbilledWork, type UnbilledWork } from "../charts/dental/billing-server";
import { bounds, type Period } from "./period";
import { AHEAD } from "./sql";
import type { Count } from "./appointments";

/**
 * The clinical work over a period, from every chart (0068 dental, 0084 face,
 * 0108 general): what was done, what is planned and waiting for a booking,
 * what was done and never billed, how the labs are doing, and the paperwork.
 *
 * A treatment is its group: a bridge across four teeth is one treatment, the
 * way the desk bills it. Its worth is the chart's own price — the lead's fee,
 * times the teeth for a bridge — the rule lib/charts/dental/billing-server
 * uses for Ready to bill.
 *
 * `doctorId` reads it as one doctor's own work (`performed_by`).
 */

export type PlannedRow = {
  id: string;
  patientId: string;
  name: string;
  label: string;
  labelAr: string | null;
  plannedAt: string;
  value: number;
  unpriced: boolean;
};

export type TreatmentsReport = {
  done: number;
  donePrev: number;
  doneValue: number;
  top: { key: string; label: string; labelAr: string | null; n: number; value: number }[];
  /** Open plans of the last year, a fact about today. */
  planned: number;
  plannedValue: number;
  /** Of those, the ones with nothing booked for the patient at all. */
  notBooked: PlannedRow[];
  notBookedValue: number;
  unbilled: UnbilledWork;
  labs: null | {
    sent: number;
    received: number;
    /** Middle days from sent to back, for work back in the period. */
    turnaround: number | null;
    turnaroundN: number;
    late: number;
    byLab: { name: string; sent: number; late: number; turnaround: number | null }[];
  };
  paperwork: {
    prescriptions: number;
    letters: Count[];
    consentsSigned: number | null;
    consentsWaiting: number | null;
    consentsExpired: number | null;
  };
};

/* A treatment's worth: the lead's price, times the teeth when it is a bridge rather than a whole arch. */
const WORTH = `coalesce(fee, 0) * case when members > 1 and not arch then members else 1 end`;

export async function treatmentsReport(
  c: PoolClient,
  args: { clinicId: string; tz: string; period: Period; dental: boolean; documents: boolean; doctorId?: string | null }
): Promise<TreatmentsReport> {
  const { clinicId, tz, period } = args;
  const b = bounds(period);
  const doc = args.doctorId ?? null;

  /* Treatments finished in the period and the one before, a group counted once, on the day its first tooth was done. */
  const GROUPS = `select coalesce(m.group_id, m.id) as gid, min(m.treatment_key) as tkey, min(m.label) as label,
                         min(m.label_ar) as label_ar, max(m.fee) as fee, count(*)::int as members,
                         bool_or(m.site !~ '^[1-8][1-8]$') as arch, min(m.done_at) as done_at
                    from chart_marks m
                   where m.clinic_id = $1 and m.kind = 'procedure' and m.status = 'done' and m.voided_at is null
                     and m.done_at >= least($2::timestamptz, $4::timestamptz)
                     and m.done_at < greatest($3::timestamptz, $5::timestamptz)
                     and ($6::uuid is null or m.performed_by = $6)
                   group by 1`;
  const [done] = (
    await c.query(
      `with g as (${GROUPS})
       select count(*) filter (where done_at >= $2 and done_at < $3)::int as cur,
              count(*) filter (where done_at >= $4 and done_at < $5)::int as prev,
              coalesce(sum(${WORTH}) filter (where done_at >= $2 and done_at < $3), 0)::float8 as value
         from g`,
      [clinicId, b.from, b.to, b.prevFrom, b.prevTo, doc]
    )
  ).rows;

  const top = (
    await c.query(
      `with g as (${GROUPS})
       select coalesce(tkey, lower(btrim(label))) as key, min(label) as label, min(label_ar) as label_ar,
              count(*)::int as n, coalesce(sum(${WORTH}), 0)::float8 as value
         from g where done_at >= $2 and done_at < $3
        group by 1 order by 4 desc, 5 desc limit 8`,
      [clinicId, b.from, b.to, b.prevFrom, b.prevTo, doc]
    )
  ).rows.map((r) => ({
    key: String(r.key),
    label: String(r.label ?? r.key),
    labelAr: (r.label_ar as string) ?? null,
    n: Number(r.n),
    value: Number(r.value),
  }));

  /*
    Planned and waiting. A plan is waiting for a booking when nothing is booked
    for it (appointment_items) and nothing at all is booked for the patient —
    somebody with a visit coming will be talked to then. The last year only:
    an older plan is history, not a list to ring round.
  */
  const plans = (
    await c.query(
      `with p as (
         select coalesce(m.group_id, m.id) as gid, m.patient_id, min(m.created_at) as planned_at,
                min(m.label) as label, min(m.label_ar) as label_ar, max(m.fee) as fee, count(*)::int as members,
                bool_or(m.site !~ '^[1-8][1-8]$') as arch, bool_or(m.fee is null) as unpriced,
                bool_or(exists (select 1 from appointment_items ai join appointments b on b.id = ai.appointment_id
                                 where ai.mark_id = m.id and ${AHEAD("b")})) as item_booked
           from chart_marks m
          where m.clinic_id = $1 and m.kind = 'procedure' and m.status = 'planned' and m.voided_at is null
            and m.created_at > now() - interval '365 days'
            and ($2::uuid is null or m.performed_by = $2)
          group by 1, 2
       )
       select p.gid, p.patient_id, pt.full_name, p.planned_at, p.label, p.label_ar, p.unpriced,
              (${WORTH})::float8 as value,
              (p.item_booked or exists (select 1 from appointments b where b.clinic_id = $1 and b.patient_id = p.patient_id and ${AHEAD("b")})) as booked
         from p join patients pt on pt.id = p.patient_id and pt.merged_into is null and pt.status <> 'archived'
        order by p.planned_at
        limit 3000`,
      [clinicId, doc]
    )
  ).rows;
  const notBooked: PlannedRow[] = plans
    .filter((r) => !r.booked)
    .map((r) => ({
      id: String(r.gid),
      patientId: String(r.patient_id),
      name: String(r.full_name),
      label: String(r.label ?? ""),
      labelAr: (r.label_ar as string) ?? null,
      plannedAt: new Date(r.planned_at).toISOString(),
      value: Number(r.value),
      unpriced: !!r.unpriced,
    }));

  const unbilled = await unbilledWork(c, clinicId, doc);

  let labs: TreatmentsReport["labs"] = null;
  if (args.dental && !doc) {
    /* `sent_on` and `due_on` are calendar days; `received_at` is an instant. Each is bounded in its own kind. */
    const rows = (
      await c.query(
        `select coalesce(dl.name, '') as lab,
                count(*) filter (where l.sent_on >= $2::date and l.sent_on < $3::date)::int as sent,
                count(*) filter (where l.received_at >= $4 and l.received_at < $5)::int as received,
                count(*) filter (where l.status = 'sent' and l.due_on < (now() at time zone $6)::date)::int as late,
                percentile_cont(0.5) within group (order by ((l.received_at at time zone $6)::date - l.sent_on))
                  filter (where l.received_at >= $4 and l.received_at < $5 and l.sent_on is not null) as turnaround,
                count(*) filter (where l.received_at >= $4 and l.received_at < $5 and l.sent_on is not null)::int as turnaround_n
           from lab_cases l
           left join dental_labs dl on dl.id = l.lab_id
          where l.clinic_id = $1 and l.status <> 'cancelled'
          group by 1`,
        [clinicId, b.fromDay, b.toDay, b.from, b.to, tz]
      )
    ).rows;
    const sum = (k: string) => rows.reduce((s, r) => s + Number(r[k]), 0);
    const [whole] = (
      await c.query(
        `select percentile_cont(0.5) within group (order by ((l.received_at at time zone $4)::date - l.sent_on)) as turnaround
           from lab_cases l
          where l.clinic_id = $1 and l.status <> 'cancelled' and l.received_at >= $2 and l.received_at < $3 and l.sent_on is not null`,
        [clinicId, b.from, b.to, tz]
      )
    ).rows;
    labs = {
      sent: sum("sent"),
      received: sum("received"),
      turnaround: whole.turnaround === null ? null : Number(whole.turnaround),
      turnaroundN: sum("turnaround_n"),
      late: sum("late"),
      byLab: rows
        .filter((r) => Number(r.sent) > 0 || Number(r.late) > 0)
        .map((r) => ({
          name: String(r.lab),
          sent: Number(r.sent),
          late: Number(r.late),
          turnaround: Number(r.turnaround_n) >= 3 && r.turnaround !== null ? Number(r.turnaround) : null,
        }))
        .sort((x, y) => y.sent - x.sent),
    };
  }

  const [paper] = (
    await c.query(
      `select (select count(*) from prescriptions x where x.clinic_id = $1 and x.created_at >= $2 and x.created_at < $3
                 and ($4::uuid is null or x.doctor_member_id = $4))::int as rx`,
      [clinicId, b.from, b.to, doc]
    )
  ).rows;
  const letters = (
    await c.query(
      `select x.kind as key, count(*)::int as n from medical_letters x
        where x.clinic_id = $1 and x.created_at >= $2 and x.created_at < $3 and ($4::uuid is null or x.doctor_member_id = $4)
        group by 1 order by 2 desc`,
      [clinicId, b.from, b.to, doc]
    )
  ).rows.map((r) => ({ key: String(r.key), n: Number(r.n) }));
  let consents = { signed: null as number | null, waiting: null as number | null, expired: null as number | null };
  if (args.documents && !doc) {
    const [d] = (
      await c.query(
        `select count(*) filter (where completed_at >= $2 and completed_at < $3)::int as signed,
                count(*) filter (where status in ('sent', 'partially_signed'))::int as waiting,
                count(*) filter (where status = 'expired' and expires_at >= $2 and expires_at < $3)::int as expired
           from documents where clinic_id = $1`,
        [clinicId, b.from, b.to]
      )
    ).rows;
    consents = { signed: d.signed, waiting: d.waiting, expired: d.expired };
  }

  return {
    done: done.cur,
    donePrev: done.prev,
    doneValue: Number(done.value),
    top,
    planned: plans.length,
    plannedValue: plans.reduce((s, r) => s + Number(r.value), 0),
    notBooked,
    notBookedValue: notBooked.reduce((s, r) => s + r.value, 0),
    unbilled,
    labs,
    paperwork: {
      prescriptions: paper.rx,
      letters,
      consentsSigned: consents.signed,
      consentsWaiting: consents.waiting,
      consentsExpired: consents.expired,
    },
  };
}
