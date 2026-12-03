import type { PoolClient } from "pg";
import { DateTime } from "luxon";
import { can, type ClinicAccess } from "../auth";
import { dueBackCount } from "../due-back";
import { owedSql } from "../invoices";
import { failureReason } from "../wa-delivery";
import { unbilledWork } from "../charts/dental/billing-server";
import type { ReportAccess } from "./access";
import type { ReportTab } from "./tabs";
import { diaryFill, fillPct } from "./diary";
import { AHEAD, DECIDED, MIN_SAMPLE } from "./sql";

/**
 * What needs the clinic's attention now — the part of Reports that answers
 * Yamen's "so they can see what needs fixing or changing".
 *
 * Each rule is a question with a threshold and a place to go and fix it. They
 * read fixed windows ending now (the last 30 days, tomorrow, today), not the
 * period on screen: "no-shows are high" is about this month's diary whichever
 * month the reader is looking at. A rule runs only for a member who can open
 * its area, and its link only when they can open the screen it points to —
 * otherwise it points at the report, which they can.
 *
 * The words live in the dictionary under `reports.insights.<key>`; this file
 * returns the numbers that fill them.
 */

export type Severity = "high" | "medium" | "low";

export type Insight = {
  key:
    | "noShows"
    | "unconfirmed"
    | "recalls"
    | "slipping"
    | "waits"
    | "planned"
    | "unbilled"
    | "labsLate"
    | "consents"
    | "owed"
    | "spend"
    | "claims"
    | "lowFill"
    | "waFailing"
    | "unanswered";
  area: ReportTab;
  severity: Severity;
  /** Breaks ties inside a severity: the bigger problem first. */
  weight: number;
  /** Filled into the sentence: {n}, {pct}, {amount}, {names}, {min}. Pre-formatted by the page where they are money. */
  vars: Record<string, string | number>;
  href: string;
  /** Which button words: `reports.insights.<key>.action`, or the plain "Open the report". */
  action: "fix" | "report";
};

const RANK: Record<Severity, number> = { high: 3, medium: 2, low: 1 };

export function rankInsights(list: Insight[]): Insight[] {
  return [...list].sort((a, b) => RANK[b.severity] - RANK[a.severity] || b.weight - a.weight);
}

export async function loadInsights(
  c: PoolClient,
  access: ClinicAccess,
  ra: ReportAccess,
  only?: ReportTab[]
): Promise<Insight[]> {
  const clinicId = access.clinicId;
  const tz = access.clinic.timezone;
  const base = `/c/${access.clinicSlug}`;
  const wants = (tab: ReportTab) => ra.tabs.includes(tab) && (!only || only.includes(tab));
  const out: Insight[] = [];
  const now = DateTime.now().setZone(tz);

  if (wants("appointments")) {
    /* No-shows: the last 30 days against the 30 before. */
    const [ns] = (
      await c.query(
        `select count(*) filter (where cur and ${DECIDED("a")})::int as decided,
                count(*) filter (where cur and a.status = 'no_show')::int as missed,
                count(*) filter (where not cur and ${DECIDED("a")})::int as decided_prev,
                count(*) filter (where not cur and a.status = 'no_show')::int as missed_prev
           from (select a.*, a.starts_at >= now() - interval '30 days' as cur
                   from appointments a
                  where a.clinic_id = $1 and a.starts_at >= now() - interval '60 days' and a.starts_at < now()) a`,
        [clinicId]
      )
    ).rows;
    if (ns.decided >= 20) {
      const pct = (ns.missed / ns.decided) * 100;
      const prevPct = ns.decided_prev >= 20 ? (ns.missed_prev / ns.decided_prev) * 100 : null;
      if (pct >= 10) {
        const reminders = (
          await c.query(
            `select 1 from automations where clinic_id = $1 and active and trigger_type = 'before_appointment' limit 1`,
            [clinicId]
          )
        ).rowCount;
        const canFix = !reminders && !!access.clinic.features.automations && can(access, "automations");
        out.push({
          key: "noShows",
          area: "appointments",
          severity: pct >= 15 || (prevPct !== null && pct - prevPct >= 5) ? "high" : "medium",
          weight: ns.missed,
          vars: { pct: Math.round(pct), n: ns.missed, reminders: reminders ? 1 : 0 },
          href: canFix ? `${base}/automations` : `${base}/reports/appointments`,
          action: canFix ? "fix" : "report",
        });
      }
    }

    /* Tomorrow, still not confirmed. */
    const tomorrow = now.startOf("day").plus({ days: 1 });
    const [un] = (
      await c.query(
        `select count(*)::int as n from appointments
          where clinic_id = $1 and starts_at >= $2 and starts_at < $3 and status in ('scheduled', 'pending_approval')`,
        [clinicId, tomorrow.toUTC().toISO(), tomorrow.plus({ days: 1 }).toUTC().toISO()]
      )
    ).rows;
    if (un.n > 0) {
      out.push({
        key: "unconfirmed",
        area: "appointments",
        severity: un.n >= 5 ? "medium" : "low",
        weight: un.n,
        vars: { n: un.n },
        href: ra.linkCalendar ? `${base}/calendar?show=unconfirmed` : `${base}/reports/appointments`,
        action: ra.linkCalendar ? "fix" : "report",
      });
    }

  }

  if (wants("patients")) {
    /* Patients the doctor asked to see again, now due and not booked (the finish sheet, 0088). */
    const due = await dueBackCount(c, clinicId);
    if (due > 0) {
      out.push({
        key: "recalls",
        area: "patients",
        severity: due >= 10 ? "medium" : "low",
        weight: due,
        vars: { n: due },
        href: ra.linkCalendar ? `${base}/calendar?tab=waitlist` : `${base}/reports/patients`,
        action: ra.linkCalendar ? "fix" : "report",
      });
    }

    /* Slipping away in the last month: last came 180–210 days ago, nothing booked. */
    const [slip] = (
      await c.query(
        `with last_seen as (
           select a.patient_id, max(a.starts_at) as last_at from appointments a
            where a.clinic_id = $1 and a.status not in ('cancelled', 'no_show', 'pending_approval') and a.starts_at < now()
            group by 1)
         select count(*)::int as n
           from patients p join last_seen s on s.patient_id = p.id
          where p.clinic_id = $1 and p.merged_into is null and p.status <> 'archived'
            and s.last_at >= now() - interval '210 days' and s.last_at < now() - interval '180 days'
            and not exists (select 1 from appointments b where b.clinic_id = $1 and b.patient_id = p.id and ${AHEAD("b")})`,
        [clinicId]
      )
    ).rows;
    if (slip.n >= 5) {
      out.push({
        key: "slipping",
        area: "patients",
        severity: "medium",
        weight: slip.n,
        vars: { n: slip.n },
        href: ra.linkPatients ? `${base}/patients?visit=180` : `${base}/reports/patients`,
        action: ra.linkPatients ? "fix" : "report",
      });
    }
  }

  if (wants("appointments")) {

    /* The waiting room over the last 30 days. */
    const [w] = (
      await c.query(
        `select count(*)::int as n,
                percentile_cont(0.5) within group (order by extract(epoch from seated_at - arrived_at) / 60) as med
           from appointments
          where clinic_id = $1 and starts_at >= now() - interval '30 days' and starts_at < now()
            and seated_at - arrived_at between interval '0' and interval '4 hours'`,
        [clinicId]
      )
    ).rows;
    if (w.n >= MIN_SAMPLE && Number(w.med) > 20) {
      out.push({
        key: "waits",
        area: "appointments",
        severity: Number(w.med) > 35 ? "high" : "medium",
        weight: Number(w.med),
        vars: { min: Math.round(Number(w.med)) },
        href: `${base}/reports/appointments#board`,
        action: "report",
      });
    }
  }

  if (wants("treatments")) {
    const [pl] = (
      await c.query(
        `select count(distinct coalesce(m.group_id, m.id))::int as n
           from chart_marks m
           join patients pt on pt.id = m.patient_id and pt.merged_into is null and pt.status <> 'archived'
          where m.clinic_id = $1 and m.kind = 'procedure' and m.status = 'planned' and m.voided_at is null
            and m.created_at > now() - interval '365 days' and m.created_at < now() - interval '14 days'
            and not exists (select 1 from appointment_items ai join appointments b on b.id = ai.appointment_id
                             where ai.mark_id = m.id and ${AHEAD("b")})
            and not exists (select 1 from appointments b where b.clinic_id = $1 and b.patient_id = m.patient_id and ${AHEAD("b")})`,
        [clinicId]
      )
    ).rows;
    if (pl.n >= 3) {
      out.push({
        key: "planned",
        area: "treatments",
        severity: pl.n >= 15 ? "high" : "medium",
        weight: pl.n,
        vars: { n: pl.n },
        href: `${base}/reports/treatments#planned`,
        action: "report",
      });
    }

    const unbilled = await unbilledWork(c, clinicId, null, 0);
    if (unbilled.stale > 0) {
      out.push({
        key: "unbilled",
        area: "treatments",
        severity: unbilled.stale >= 5 ? "high" : "medium",
        weight: unbilled.stale,
        vars: { n: unbilled.stale, patients: unbilled.patients },
        href: ra.linkInvoices ? `${base}/invoices` : `${base}/reports/treatments#unbilled`,
        action: ra.linkInvoices ? "fix" : "report",
      });
    }

    if (ra.modules.dental) {
      const [lab] = (
        await c.query(
          `select count(*)::int as n from lab_cases
            where clinic_id = $1 and status = 'sent' and due_on < (now() at time zone $2)::date`,
          [clinicId, tz]
        )
      ).rows;
      if (lab.n > 0) {
        const canLabs = can(access, "patients.charts") || can(access, "invoices");
        out.push({
          key: "labsLate",
          area: "treatments",
          severity: lab.n >= 3 ? "medium" : "low",
          weight: lab.n,
          vars: { n: lab.n },
          href: canLabs ? `${base}/labs` : `${base}/reports/treatments#labs`,
          action: canLabs ? "fix" : "report",
        });
      }
    }

    if (ra.modules.documents) {
      const [d] = (
        await c.query(
          `select count(*)::int as n from documents
            where clinic_id = $1 and status in ('sent', 'partially_signed') and coalesce(sent_at, created_at) < now() - interval '7 days'`,
          [clinicId]
        )
      ).rows;
      if (d.n > 0) {
        out.push({
          key: "consents",
          area: "treatments",
          severity: d.n >= 5 ? "medium" : "low",
          weight: d.n,
          vars: { n: d.n },
          href: `${base}/documents`,
          action: "fix",
        });
      }
    }
  }

  if (wants("money")) {
    const [o] = (
      await c.query(
        `select count(*)::int as n, count(distinct i.patient_id)::int as patients,
                coalesce(sum(i.total - i.amount_paid), 0)::float8 as amount
           from invoices i
          where i.clinic_id = $1 and ${owedSql("i")} and i.created_at < now() - interval '60 days'`,
        [clinicId]
      )
    ).rows;
    if (Number(o.amount) > 0) {
      out.push({
        key: "owed",
        area: "money",
        severity: o.n >= 10 ? "high" : "medium",
        weight: Number(o.amount),
        vars: { n: o.n, patients: o.patients, amount: Number(o.amount) },
        href: ra.owes ? `${base}/invoices?status=unpaid` : `${base}/reports/money`,
        action: ra.owes ? "fix" : "report",
      });
    }

    if (ra.spend) {
      const today = now.startOf("day").plus({ days: 1 });
      const [s] = (
        await c.query(
          `select (select coalesce(sum(amount), 0) from expenses where clinic_id = $1 and spent_on >= $2::date and spent_on < $3::date)::float8 as spent,
                  (select coalesce(sum(amount), 0) from expenses where clinic_id = $1 and spent_on >= $4::date and spent_on < $2::date)::float8 as spent_prev,
                  (select coalesce(sum(p.amount), 0) from payments p join invoices v on v.id = p.invoice_id and v.status <> 'void'
                    where p.clinic_id = $1 and p.paid_at >= $5 and p.paid_at < $6)::float8 as took,
                  (select coalesce(sum(p.amount), 0) from payments p join invoices v on v.id = p.invoice_id and v.status <> 'void'
                    where p.clinic_id = $1 and p.paid_at >= $7 and p.paid_at < $5)::float8 as took_prev`,
          [
            clinicId,
            today.minus({ days: 30 }).toISODate(),
            today.toISODate(),
            today.minus({ days: 60 }).toISODate(),
            today.minus({ days: 30 }).toUTC().toISO(),
            today.toUTC().toISO(),
            today.minus({ days: 60 }).toUTC().toISO(),
          ]
        )
      ).rows;
      const spentUp = s.spent_prev > 0 ? ((s.spent - s.spent_prev) / s.spent_prev) * 100 : null;
      if (spentUp !== null && spentUp >= 20 && s.took <= s.took_prev) {
        out.push({
          key: "spend",
          area: "money",
          severity: "medium",
          weight: spentUp,
          vars: { pct: Math.round(spentUp) },
          href: `${base}/expenses`,
          action: "fix",
        });
      }
    }

    if (ra.modules.insurance) {
      const [cl] = (
        await c.query(
          `select count(*) filter (where claim_status = 'rejected')::int as rejected,
                  count(*) filter (where claim_status = 'submitted' and claim_submitted_at < now() - interval '90 days')::int as aging
             from invoices
            where clinic_id = $1 and status <> 'void' and credit_note_of is null`,
          [clinicId]
        )
      ).rows;
      if (cl.rejected + cl.aging > 0) {
        out.push({
          key: "claims",
          area: "money",
          severity: cl.rejected > 0 ? "medium" : "low",
          weight: cl.rejected * 2 + cl.aging,
          vars: { rejected: cl.rejected, aging: cl.aging, n: cl.rejected + cl.aging },
          href: `${base}/claims`,
          action: "fix",
        });
      }
    }
  }

  if (wants("team")) {
    const today = now.startOf("day");
    const fills = await diaryFill(c, {
      clinicId,
      tz,
      fromDay: today.minus({ days: 30 }).toISODate()!,
      toDay: today.plus({ days: 1 }).toISODate()!,
    });
    /* A doctor whose diary is not used at all (nothing booked in 30 days) is not a quiet diary — leave them out. */
    const low = [...fills.entries()]
      .filter(([, f]) => f.booked > 0)
      .map(([id, f]) => ({ id, pct: fillPct(f) }))
      .filter((x) => x.pct !== null && x.pct < 40);
    if (low.length) {
      const names = (
        await c.query(
          `select u.full_name from clinic_members cm join users u on u.id = cm.user_id
            where cm.id = any($1::uuid[]) and cm.active order by u.full_name`,
          [low.map((x) => x.id)]
        )
      ).rows.map((r) => String(r.full_name));
      if (names.length) {
        out.push({
          key: "lowFill",
          area: "team",
          severity: "low",
          weight: names.length,
          // Each name isolated (FSI…PDI): an Arabic name inside an English sentence would otherwise reorder it.
          vars: { n: names.length, names: names.slice(0, 3).map((x) => `⁨${x}⁩`).join(" · ") },
          href: `${base}/reports/team`,
          action: "report",
        });
      }
    }
  }

  if (wants("messages")) {
    const fails = (
      await c.query(
        `select m.status, m.error, count(*)::int as n from messages m
          where m.clinic_id = $1 and m.direction = 'out' and m.created_at >= now() - interval '7 days'
            and m.status in ('sent', 'delivered', 'read', 'failed')
          group by 1, 2`,
        [clinicId]
      )
    ).rows;
    const total = fails.reduce((s, r) => s + Number(r.n), 0);
    const failedRows = fails.filter((r) => r.status === "failed");
    const failed = failedRows.reduce((s, r) => s + Number(r.n), 0);
    if (failed >= 5 && total > 0 && failed / total > 0.05) {
      /* The fix depends on why: a dropped phone is Settings → WhatsApp; wrong numbers are the patients' files. */
      const byReason = new Map<string, number>();
      for (const r of failedRows) {
        const k = failureReason(r.error as string | null).reason;
        byReason.set(k, (byReason.get(k) ?? 0) + Number(r.n));
      }
      const top = [...byReason.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "other";
      const phone = top === "connectionLost" || top === "restricted";
      const canSettings = phone && can(access, "settings.whatsapp");
      out.push({
        key: "waFailing",
        area: "messages",
        severity: "high",
        weight: failed,
        vars: { n: failed, pct: Math.round((failed / total) * 100), reason: top },
        href: canSettings ? `${base}/settings/whatsapp` : `${base}/reports/messages#failures`,
        action: canSettings ? "fix" : "report",
      });
    }

    const [un] = (
      await c.query(
        `select count(*)::int as n from conversations
          where clinic_id = $1 and status = 'open' and last_message_direction = 'in'
            and last_message_at < now() - interval '24 hours' and last_message_at > now() - interval '30 days'`,
        [clinicId]
      )
    ).rows;
    if (un.n >= 3) {
      out.push({
        key: "unanswered",
        area: "messages",
        severity: un.n >= 10 ? "high" : "medium",
        weight: un.n,
        vars: { n: un.n },
        href: can(access, "conversations") ? `${base}/conversations` : `${base}/reports/messages`,
        action: can(access, "conversations") ? "fix" : "report",
      });
    }
  }

  return rankInsights(out);
}
