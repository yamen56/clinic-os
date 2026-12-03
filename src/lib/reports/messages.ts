import type { PoolClient } from "pg";
import { DateTime } from "luxon";
import { failureReason, type FailReason } from "../wa-delivery";
import { isWithinHours, parseWeeklyHours } from "../hours";
import { bounds, type Period } from "./period";
import { DECIDED, MIN_SAMPLE } from "./sql";
import type { Count } from "./appointments";

/**
 * WhatsApp over a period: what the clinic sent and whether it arrived, why
 * the failures failed, how quickly patients got an answer, whether reminders
 * line up with fewer missed visits, and how the automations and campaigns ran.
 *
 * Read receipts undercount: a patient can switch them off, and the clinic
 * never sends its own (lib/inbox). Delivered is the honest figure.
 */

export type MessagesReport = {
  sent: number;
  sentPrev: number;
  delivered: number;
  read: number;
  failed: number;
  failedPrev: number;
  /** Who sent what went out: staff, automation, campaign, ai, system. */
  byKind: Count[];
  failures: { reason: FailReason; n: number }[];
  inbound: number;
  replies: { n: number; median: number | null; inHoursN: number; inHoursMedian: number | null; unanswered: number };
  /** Of visits that were due and decided, those that got a reminder vs not — null unless both sides are big enough. */
  reminders: null | { reminded: { n: number; noShows: number }; not: { n: number; noShows: number } };
  automations: null | { id: string; name: string; runs: number; completed: number; failed: number }[];
  campaigns: null | { id: string; name: string; total: number; sent: number; failed: number }[];
  optOuts: number;
  ai: null | { messages: number; bookings: number; escalations: number };
};

const median = (xs: number[]): number | null => {
  if (xs.length < MIN_SAMPLE) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

export async function messagesReport(
  c: PoolClient,
  args: { clinicId: string; tz: string; period: Period; automations: boolean; campaigns: boolean; ai: boolean }
): Promise<MessagesReport> {
  const { clinicId, tz, period } = args;
  const b = bounds(period);

  const [out] = (
    await c.query(
      `select count(*) filter (where cur and status in ('sent', 'delivered', 'read'))::int as sent,
              count(*) filter (where prv and status in ('sent', 'delivered', 'read'))::int as sent_prev,
              count(*) filter (where cur and status in ('delivered', 'read'))::int as delivered,
              count(*) filter (where cur and status = 'read')::int as read,
              count(*) filter (where cur and status = 'failed')::int as failed,
              count(*) filter (where prv and status = 'failed')::int as failed_prev
         from (select m.status, (m.created_at >= $2 and m.created_at < $3) as cur, (m.created_at >= $4 and m.created_at < $5) as prv
                 from messages m
                where m.clinic_id = $1 and m.direction = 'out' and m.status <> 'cancelled'
                  and m.created_at >= least($2::timestamptz, $4::timestamptz) and m.created_at < $3) x`,
      [clinicId, b.from, b.to, b.prevFrom, b.prevTo]
    )
  ).rows;

  const kinds = (
    await c.query(
      `select m.sender_kind as key, count(*)::int as n from messages m
        where m.clinic_id = $1 and m.direction = 'out' and m.status in ('sent', 'delivered', 'read')
          and m.created_at >= $2 and m.created_at < $3
        group by 1 order by 2 desc`,
      [clinicId, b.from, b.to]
    )
  ).rows.map((r) => ({ key: String(r.key), n: Number(r.n) }));

  /* The stored code says why (0104); one reason can be many raw codes, so they are folded here. */
  const failRows = (
    await c.query(
      `select m.error, count(*)::int as n from messages m
        where m.clinic_id = $1 and m.direction = 'out' and m.status = 'failed' and m.created_at >= $2 and m.created_at < $3
        group by 1`,
      [clinicId, b.from, b.to]
    )
  ).rows;
  const fails = new Map<FailReason, number>();
  for (const r of failRows) {
    const reason = failureReason(r.error as string | null).reason;
    fails.set(reason, (fails.get(reason) ?? 0) + Number(r.n));
  }

  const [inb] = (
    await c.query(
      `select count(*)::int as n from messages m
        where m.clinic_id = $1 and m.direction = 'in' and m.created_at >= $2 and m.created_at < $3`,
      [clinicId, b.from, b.to]
    )
  ).rows;

  /*
    How long a patient waited for an answer. A question is a message from the
    patient that follows something other than their own last message — three
    lines in a row are one question. An answer is the next message a person
    or the AI receptionist sent; an automation or a campaign is not an answer.
    The middle wait, and the middle wait for questions sent while the clinic
    was open — a message at 23:00 answered at 09:00 is not slow.
  */
  const asks = (
    await c.query(
      `with m as (
         select x.conversation_id, x.direction, x.created_at,
                lag(x.direction) over (partition by x.conversation_id order by x.created_at) as prev_dir
           from messages x
          where x.clinic_id = $1 and x.created_at >= $2::timestamptz - interval '3 days' and x.created_at < $3
            and x.status <> 'cancelled' and x.sender_kind not in ('automation', 'campaign', 'system')
       )
       select a.created_at as asked_at,
              (select r.created_at from messages r
                where r.conversation_id = a.conversation_id and r.direction = 'out' and r.sender_kind in ('staff', 'ai')
                  and r.status <> 'cancelled' and r.created_at > a.created_at
                order by r.created_at limit 1) as replied_at
         from m a
        where a.direction = 'in' and a.prev_dir is distinct from 'in' and a.created_at >= $2 and a.created_at < $3
        limit 5000`,
      [clinicId, b.from, b.to]
    )
  ).rows;
  const [clinic] = (await c.query(`select working_hours from clinics where id = $1`, [clinicId])).rows;
  const hours = parseWeeklyHours(clinic?.working_hours);
  const waits: number[] = [];
  const inHours: number[] = [];
  for (const r of asks) {
    if (!r.replied_at) continue;
    const mins = (new Date(r.replied_at).getTime() - new Date(r.asked_at).getTime()) / 60000;
    waits.push(mins);
    const at = DateTime.fromJSDate(new Date(r.asked_at)).setZone(tz);
    if (isWithinHours(hours, at, at.plus({ minutes: 1 }))) inHours.push(mins);
  }

  /* Waiting on the clinic now: the patient spoke last, a day or more ago, within the last month. */
  const [open] = (
    await c.query(
      `select count(*)::int as n from conversations
        where clinic_id = $1 and status = 'open' and last_message_direction = 'in'
          and last_message_at < now() - interval '24 hours' and last_message_at > now() - interval '30 days'`,
      [clinicId]
    )
  ).rows;

  /*
    Visits that got a reminder against visits that did not, and how many of
    each were missed. A description, not a proof: the visits that got none may
    differ in other ways (booked the same day, say).
  */
  const rem = (
    await c.query(
      `select exists (select 1 from automation_runs r
                        join automations au on au.id = r.automation_id and au.trigger_type = 'before_appointment'
                        join messages m on m.automation_run_id = r.id and m.direction = 'out' and m.status in ('sent', 'delivered', 'read')
                       where r.appointment_id = a.id) as reminded,
              count(*)::int as n, count(*) filter (where a.status = 'no_show')::int as no_shows
         from appointments a
        where a.clinic_id = $1 and a.starts_at >= $2 and a.starts_at < least($3::timestamptz, now()) and ${DECIDED("a")}
        group by 1`,
      [clinicId, b.from, b.to]
    )
  ).rows;
  const side = (on: boolean) => {
    const r = rem.find((x) => !!x.reminded === on);
    return { n: Number(r?.n ?? 0), noShows: Number(r?.no_shows ?? 0) };
  };
  const reminded = side(true);
  const notReminded = side(false);

  const automations = args.automations
    ? (
        await c.query(
          `select au.id, au.name, count(*)::int as runs,
                  count(*) filter (where r.status = 'completed')::int as completed,
                  count(*) filter (where r.status = 'failed')::int as failed
             from automation_runs r join automations au on au.id = r.automation_id
            where r.clinic_id = $1 and r.started_at >= $2 and r.started_at < $3
            group by 1, 2 order by 3 desc limit 10`,
          [clinicId, b.from, b.to]
        )
      ).rows.map((r) => ({ id: String(r.id), name: String(r.name), runs: Number(r.runs), completed: Number(r.completed), failed: Number(r.failed) }))
    : null;

  const campaigns = args.campaigns
    ? (
        await c.query(
          `select c.id, c.name, coalesce(c.total_count, 0)::int as total,
                  count(cr.id) filter (where cr.status = 'sent')::int as sent,
                  count(cr.id) filter (where cr.status = 'failed')::int as failed
             from campaigns c left join campaign_recipients cr on cr.campaign_id = c.id
            where c.clinic_id = $1 and c.started_at >= $2 and c.started_at < $3
            group by c.id, c.name, c.total_count, c.started_at
            order by c.started_at desc limit 10`,
          [clinicId, b.from, b.to]
        )
      ).rows.map((r) => ({ id: String(r.id), name: String(r.name), total: Number(r.total), sent: Number(r.sent), failed: Number(r.failed) }))
    : null;

  const [opt] = (
    await c.query(`select count(*)::int as n from patients where clinic_id = $1 and merged_into is null and automation_opt_out`, [clinicId])
  ).rows;

  let ai: MessagesReport["ai"] = null;
  if (args.ai) {
    const [u] = (
      await c.query(
        `select coalesce(sum(messages_out), 0)::int as messages, coalesce(sum(bookings), 0)::int as bookings,
                coalesce(sum(escalations), 0)::int as escalations
           from ai_usage where clinic_id = $1 and day >= $2::date and day < $3::date`,
        [clinicId, b.fromDay, b.toDay]
      )
    ).rows;
    ai = u.messages + u.bookings + u.escalations > 0 ? { messages: u.messages, bookings: u.bookings, escalations: u.escalations } : null;
  }

  return {
    sent: out.sent,
    sentPrev: out.sent_prev,
    delivered: out.delivered,
    read: out.read,
    failed: out.failed,
    failedPrev: out.failed_prev,
    byKind: kinds,
    failures: [...fails.entries()].map(([reason, n]) => ({ reason, n })).sort((x, y) => y.n - x.n),
    inbound: inb.n,
    replies: {
      n: waits.length,
      median: median(waits),
      inHoursN: inHours.length,
      inHoursMedian: median(inHours),
      unanswered: open.n,
    },
    reminders:
      reminded.n >= MIN_SAMPLE && notReminded.n >= MIN_SAMPLE ? { reminded, not: notReminded } : null,
    automations,
    campaigns,
    optOuts: opt.n,
    ai,
  };
}
