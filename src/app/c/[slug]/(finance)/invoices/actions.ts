"use server";

import { revalidatePath } from "next/cache";
import { requireClinic, can, type ClinicAccess } from "@/lib/auth";
import { inClinic } from "@/lib/clinic-api";
import { audit } from "@/lib/audit";
import { invoiceDaySql, invoiceScopeSql, mayTouchInvoice, ownInvoicesOnly } from "@/lib/invoice-scope";
import {
  nextInvoiceNumber,
  nextReceiptNumber,
  computeInvoice,
  refreshInvoiceStatus,
  round2,
  DELETABLE_INVOICE_SQL,
  TAX_CATEGORIES,
  type InvoiceItemInput,
} from "@/lib/invoices";
import { isUuid } from "@/lib/uuid";
import { pastDayInstant } from "@/lib/dates";
import type { PoolClient } from "pg";
import { queueWhatsAppMessage } from "@/lib/outbound";
import { systemMessage } from "@/lib/system-messages";
import { emitTrigger } from "@/lib/triggers";
import { enqueueEinvoiceSubmit, requeueEinvoiceSubmit } from "@/lib/einvoice/jobs";
import { coverHolds, insurerShareFor, ruleOf } from "@/lib/insurance";
import { isReady, loadEinvoiceSettings } from "@/lib/einvoice/settings";
import { renderUrlToPdf } from "@/lib/pdf";
import { loadBilled } from "@/lib/charts/dental/billing-server";
import { saveFile } from "@/lib/storage";
import { invoicePrintUrl } from "@/lib/invoice-link";
import { takeInvoiceSupplies } from "@/lib/stock";
import { z } from "zod";

const createSchema = z.object({
  patientId: z.string().uuid(),
  appointmentId: z.string().uuid().nullable().optional(),
  items: z
    .array(
      z.object({
        serviceId: z.string().uuid().nullable().optional(),
        description: z.string().min(1).max(200),
        qty: z.coerce.number().positive().max(999),
        unitPrice: z.coerce.number().min(0).max(1_000_000),
        // Per line now, not once at the bottom of the invoice — see computeInvoice.
        discountAmount: z.coerce.number().min(0).default(0),
        taxCategory: z.enum(TAX_CATEGORIES).default("S"),
        taxRate: z.coerce.number().min(0).max(100).default(0),
        /*
          Whose work this line was. The rate is deliberately *not* here: the
          browser says who, the server says at what percentage, and a client
          that could name its own commission would be a client that could pay
          its doctor anything.
        */
        doctorMemberId: z.string().uuid().nullable().optional(),
        /** The chart work this line bills, when it came from a patient's treatment plan. */
        markId: z.string().uuid().nullable().optional(),
      })
    )
    .min(1),
  notes: z.string().max(1000).default(""),
  /*
    What the clinic calls this invoice. Optional by design — most invoices are
    one visit and the number says enough — so `default("")` rather than a
    required field with a placeholder somebody has to type past.
  */
  title: z.string().max(120).default(""),
  /*
    Whether this one goes to JoFotara. Absent means "whatever the clinic's
    default is", which is not the same as false and is why it is optional rather
    than defaulted here — the answer lives in clinic_einvoice_settings and is
    read below.
  */
  fileEinvoice: z.boolean().optional(),
  /*
    The invoice's date, when it is not today (Yamen, 2026-11-20): the work is
    often written up afterwards. It is the date the invoice carries — on the
    list, the PDF, and to JoFotara. When it was entered stays `created_at`.
  */
  issueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullish(),
});

export async function createInvoiceAction(
  slug: string,
  data: unknown
): Promise<{ id?: string; error?: string }> {
  const access = await requireClinic(slug);
  if (!can(access, "invoices")) return { error: "forbidden" };
  const parsed = createSchema.safeParse(data);
  if (!parsed.success) return { error: "invalid" };
  const d = parsed.data;
  // Today or earlier, in the clinic's own calendar; today is stored as today, exactly as before.
  const dated = pastDayInstant(d.issueDate, access.clinic.timezone);
  if (!dated.ok) return { error: "bad_date" };
  const issueDay = dated.at ? d.issueDate! : null;

  return inClinic(access, async (c) => {
    /*
      The patient's cover, read with the company's rule and the clinic's own
      today in one round trip. Dates as text: see src/lib/insurance.ts.
    */
    const patient = (
      await c.query(
        `select p.id, p.insurer_id, p.insurance_valid_until::text as valid_until,
                ins.coverage_percent, ins.coverage_cap,
                ((now() at time zone cl.timezone))::date::text as today
           from patients p
           join clinics cl on cl.id = p.clinic_id
           left join insurers ins on ins.id = p.insurer_id and ins.clinic_id = p.clinic_id
          where p.id = $1 and p.clinic_id = $2`,
        [d.patientId, access.clinicId]
      )
    ).rows[0];
    if (!patient) return { error: "patient_not_found" };

    /*
      Chart work billed from the plan: this patient's own, still standing, not
      billed already, nor twice on this one — a treatment is billed once, whole,
      and paid off over the visits. Checked before anything is written, so a
      refused invoice leaves nothing half-made. The rows are locked while this
      invoice is made: two desks billing the same crown at once wait for each
      other, and the second finds it billed.
    */
    const marked = [...new Set(d.items.map((it) => it.markId).filter((x): x is string => !!x))];
    if (marked.length) {
      const own = await c.query(
        `select m.id from chart_marks m
          where m.id = any($1::uuid[]) and m.clinic_id = $2 and m.patient_id = $3 and m.voided_at is null
          for update of m`,
        [marked, access.clinicId, d.patientId]
      );
      if (own.rowCount !== marked.length) return { error: "invalid_mark" };
      for (const id of marked) {
        if (d.items.filter((it) => it.markId === id).length > 1) return { error: "already_billed" };
      }
      for (const b of await loadBilled(c, access.clinicId, marked)) {
        if (b.qty > 0) return { error: "already_billed" };
      }
    }

    const { seq, number } = await nextInvoiceNumber(c, access.clinicId);
    const totals = computeInvoice(d.items as InvoiceItemInput[]);
    const currency = access.clinic.currency;
    // The clinic's standing answer, unless the person raising it said otherwise.
    const einv = await loadEinvoiceSettings(c, access.clinicId);
    const fileEinvoice = d.fileEinvoice ?? einv.fileByDefault;
    /*
      What the company pays, when the clinic has told us its terms. Without a
      rule the amount stays zero until somebody sets it — what a company covers
      is the clinic's decision, and a rule is that decision made once instead of
      at every visit. Lapsed cover takes nothing: the invoice still names the
      company, so the claim can be made if the patient renewed, but the patient
      is not told the insurer will pay when the file says it will not.

      Set here, at creation, rather than later on the claim card: the insurer's
      share decides what is filed with JoFotara for the patient, and it locks
      once filing starts — so the moment before the first payment is the moment
      to get it right.
    */
    const insurerAmount = coverHolds(patient.insurer_id, patient.valid_until, patient.today)
      ? insurerShareFor(totals.total, ruleOf(patient))
      : 0;

    const inv = await c.query(
      /*
        The insurer comes off the patient's file, so an insured patient's
        invoice already knows who to claim from and reception is not asked the
        same question at every visit.
      */
      `insert into invoices (clinic_id, patient_id, appointment_id, seq, number, currency,
                             subtotal, discount_amount, tax_rate, tax_amount, total, notes, created_by,
                             title, file_einvoice,
                             issue_date, insurer_id, claim_status, insurer_amount)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15,
               coalesce($18::date, ((now() at time zone (select timezone from clinics where id = $1)))::date),
               $16, case when $16::uuid is null then 'none' else 'to_submit' end, $17)
       returning id`,
      [
        access.clinicId, d.patientId, d.appointmentId ?? null, seq, number, currency,
        totals.subtotal, totals.discount, totals.taxRate, totals.taxAmount, totals.total,
        d.notes, access.session.user.id, d.title.trim(), fileEinvoice,
        patient.insurer_id ?? null, insurerAmount, issueDay,
      ]
    );
    const invoiceId = inv.rows[0].id as string;
    /*
      The rates, read once and from the database rather than from the request.

      Scoped to this clinic and to members who are actually doctors — foreign
      key validation runs as the table owner and so bypasses RLS, which means a
      forged uuid from another clinic would satisfy the constraint. The same
      check `sectionBelongs` exists for, for the same reason.

      A member with no `commission_percent` has no arrangement, so no row is
      written and the line simply has no doctor attached. That is what keeps
      this whole feature inert for a clinic that does not split revenue.

      With the rate, the deal on a treatment's lab costs (`costs_rule`, 0081),
      frozen beside the line.
    */
    const wanted = [...new Set(d.items.map((it) => it.doctorMemberId).filter(Boolean))] as string[];
    const rates = new Map<string, { rate: number; rule: string }>();
    if (wanted.length) {
      const r = await c.query(
        `select id, commission_percent, costs_rule from clinic_members
          where clinic_id = $1 and role = 'doctor' and id = any($2::uuid[])
            and commission_percent is not null`,
        [access.clinicId, wanted]
      );
      for (const row of r.rows) rates.set(row.id as string, { rate: Number(row.commission_percent), rule: row.costs_rule as string });
    }

    let sort = 0;
    for (const [i, it] of d.items.entries()) {
      // Straight from computeInvoice, so what is stored on the line is exactly
      // what the header was summed from — nothing recalculated a second way.
      const line = totals.lines[i];
      const item = await c.query(
        /*
          The service's billing code is copied onto the line as it stands today,
          like the price: a claim argues from what was billed, and recoding the
          service next month must not rewrite last month's invoices.
        */
        `insert into invoice_items (clinic_id, invoice_id, service_id, description, qty, unit_price, amount,
                                    discount_amount, tax_category, tax_rate, tax_amount, sort, fee_code)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12,
                 (select fee_code from services where id = $3 and clinic_id = $1))
         returning id`,
        [
          access.clinicId, invoiceId, it.serviceId ?? null, it.description,
          it.qty, it.unitPrice, line.amount,
          line.discount, line.taxCategory, line.taxRate, line.tax, sort++,
        ]
      );
      // Which chart work the line bills: kept beside the line, never on it.
      if (it.markId) {
        await c.query(`insert into invoice_item_marks (invoice_item_id, mark_id, clinic_id) values ($1, $2, $3)`, [
          item.rows[0].id,
          it.markId,
          access.clinicId,
        ]);
      }
      const deal = it.doctorMemberId ? rates.get(it.doctorMemberId) : undefined;
      if (it.doctorMemberId && deal !== undefined) {
        await c.query(
          `insert into invoice_line_doctors (invoice_item_id, clinic_id, doctor_member_id, commission_percent, costs_rule)
           values ($1, $2, $3, $4, $5)`,
          [item.rows[0].id, access.clinicId, it.doctorMemberId, deal.rate, deal.rule]
        );
      }
    }
    /*
      What the billed services used comes off the shelf (0135): each line that
      bills a service with supplies and is not chart work — chart work took its
      own when it was done. Cancelling or deleting the invoice puts them back.
    */
    await takeInvoiceSupplies(c, invoiceId, access.session.user.id);
    await audit(c, {
      clinicId: access.clinicId,
      userId: access.session.user.id,
      impersonatedBy: access.session.impersonatedBy,
      action: "invoice.create",
      entity: "invoice",
      entityId: invoiceId,
      detail: { number, total: totals.total, title: d.title.trim(), fileEinvoice },
    });
    revalidatePath(`/c/${slug}/invoices`);
    return { id: invoiceId };
  });
}

export async function sendInvoiceAction(slug: string, invoiceId: string): Promise<{ error?: string }> {
  const access = await requireClinic(slug);
  if (!can(access, "invoices")) return { error: "forbidden" };

  // Generate the PDF outside the DB transaction (Chromium visits the public page)
  const pre = await inClinic(access, async (c) => {
    if (!(await mayTouchInvoice(c, access, invoiceId))) return { error: "not_found" };
    const inv = (
      await c.query(
        `select i.id, i.patient_id, i.number, i.total, i.currency, i.public_token, i.pdf_path,
                i.status, i.amount_paid, i.einvoice_status,
                patient_reach_phone(p.id) as phone_e164, p.full_name, cl.name, cl.name_ar, cl.default_locale,
                coalesce(ws.status = 'connected', false) as wa_connected
         from invoices i
         join patients p on p.id = i.patient_id
         join clinics cl on cl.id = i.clinic_id
         left join whatsapp_sessions ws on ws.clinic_id = i.clinic_id
         where i.id = $1 and i.clinic_id = $2 and i.status <> 'void'`,
        [invoiceId, access.clinicId]
      )
    ).rows[0];
    if (!inv) return null;
    /*
      Handing the invoice to the patient is the other moment it must be filed.
      Payment is the primary trigger, but a bill they take away and never settle
      would otherwise never be reported at all — and the PDF about to be sent is
      the very document that has to carry the stamp.
    */
    if (inv.einvoice_status === "not_required") {
      await enqueueEinvoiceSubmit(c, access.clinicId, invoiceId, "delivered");
      inv.einvoice_status = (
        await c.query(`select einvoice_status from invoices where id = $1`, [invoiceId])
      ).rows[0].einvoice_status;
    }
    return inv;
  });
  if (!pre) return { error: "not_found" };
  if (!pre.phone_e164) return { error: "no_phone" };
  if (!pre.wa_connected) return { error: "wa_disconnected" };
  /*
    An invoice PDF without its QR is precisely the document that is not
    compliant, so sending waits for the stamp rather than racing it. In practice
    that is a second or two; when it is longer, the clinic is told why instead of
    handing the patient something they will have to be given again.
  */
  if (pre.einvoice_status === "pending") return { error: "einvoice_pending" };
  if (pre.einvoice_status === "failed") return { error: "einvoice_failed" };

  let pdfPath = pre.pdf_path as string | null;
  try {
    const base = process.env.APP_URL || "http://localhost:3000";
    const pdf = await renderUrlToPdf(invoicePrintUrl(base, "inv", pre.public_token));
    const saved = await saveFile(access.clinicId, "invoices", `${pre.number}.pdf`, pdf);
    pdfPath = saved.storagePath;
  } catch (e) {
    console.error("invoice pdf failed", e);
    if (!pdfPath) return { error: "pdf_failed" };
  }

  return inClinic(access, async (c) => {
    const base = process.env.APP_URL || "http://localhost:3000";
    const isAr = pre.default_locale !== "en";
    const clinicName = isAr ? pre.name_ar || pre.name : pre.name;
    /*
      A settled invoice is sent as proof of payment, not as a bill. Telling
      somebody who has already paid that their "total" is 100 reads as a demand
      and produces exactly the phone call this was meant to save.
    */
    const settled = pre.status === "paid";
    const body = (
      await systemMessage(c, {
        clinicId: access.clinicId,
        key: settled ? "invoice_receipt" : "invoice_sent",
        lang: isAr ? "ar" : "en",
        vars: {
          "clinic.name": clinicName,
          "invoice.number": pre.number,
          "invoice.total": `${Number(pre.total).toFixed(2)} ${pre.currency}`,
          "invoice.paid": `${Number(pre.amount_paid).toFixed(2)} ${pre.currency}`,
          "invoice.link": `${base}/inv/${pre.public_token}`,
        },
      })
    ).body;

    await queueWhatsAppMessage(c, {
      clinicId: access.clinicId,
      phoneE164: pre.phone_e164,
      senderKind: "staff",
      senderUserId: access.session.user.id,
      body,
      msgType: "document",
      mediaPath: pdfPath,
      mediaName: `${pre.number}.pdf`,
      mediaMime: "application/pdf",
    });
    await c.query(
      `update invoices set sent_at = coalesce(sent_at, now()), pdf_path = $3,
         status = case when status = 'draft' then 'sent' else status end
       where id = $1 and clinic_id = $2`,
      [invoiceId, access.clinicId, pdfPath]
    );
    await audit(c, {
      clinicId: access.clinicId,
      userId: access.session.user.id,
      impersonatedBy: access.session.impersonatedBy,
      action: "invoice.send",
      entity: "invoice",
      entityId: invoiceId,
    });
    /*
      `invoice_sent` means a bill went out, and automations hang chasing steps
      off it. Re-sending a paid invoice as a receipt must not start a chase for
      money already received — which is newly possible now that the button stays
      after payment.
    */
    // The patient travels with it: without them the flow had nobody to message,
    // and every "invoice sent" automation skipped its sends as "no phone".
    if (!settled) await emitTrigger(c, access.clinicId, "invoice_sent", { invoiceId, patientId: pre.patient_id });
    revalidatePath(`/c/${slug}/invoices`);
    return {};
  });
}

const PAYMENT_METHODS = ["cash", "cliq", "card", "transfer"];

/**
 * One payment landing on one invoice, and all that follows from it. Taking
 * money for one invoice and for a patient's whole balance do exactly the same
 * thing per invoice, so both come through here.
 */
async function applyPayment(
  c: PoolClient,
  access: ClinicAccess,
  inv: { id: string; patient_id: string },
  p: { amount: number; method: string; reference: string; paidAt: string | null }
): Promise<void> {
  await c.query(
    `insert into payments (clinic_id, invoice_id, patient_id, amount, method, reference, paid_at, recorded_by)
     values ($1, $2, $3, $4, $5, $6, coalesce($7::timestamptz, now()), $8)`,
    [access.clinicId, inv.id, inv.patient_id, p.amount, p.method, p.reference.slice(0, 100), p.paidAt, access.session.user.id]
  );
  await refreshInvoiceStatus(c, inv.id);
  /*
    The moment the sale is real, and the moment cash-versus-receivable becomes
    knowable — which is why it is the primary trigger. It queues a job and
    returns: whether ISTD is reachable has no bearing on whether this clinic
    can take money from the person in front of them.
  */
  await enqueueEinvoiceSubmit(c, access.clinicId, inv.id, "paid");
  const after = (await c.query(`select status from invoices where id = $1`, [inv.id])).rows[0];
  await emitTrigger(c, access.clinicId, "payment_received", {
    invoiceId: inv.id,
    patientId: inv.patient_id,
    amount: p.amount,
    fullyPaid: after?.status === "paid",
  });
  await audit(c, {
    clinicId: access.clinicId,
    userId: access.session.user.id,
    impersonatedBy: access.session.impersonatedBy,
    action: "payment.record",
    entity: "invoice",
    entityId: inv.id,
    detail: { amount: p.amount, method: p.method, ...(p.paidAt ? { paidAt: p.paidAt } : {}) },
  });
}

export async function recordPaymentAction(
  slug: string,
  /** `paidOn`: the clinic day it was paid, when it was not today (2026-11-20). */
  data: { invoiceId: string; amount: number; method: string; reference: string; paidOn?: string | null }
): Promise<{ error?: string }> {
  const access = await requireClinic(slug);
  if (!can(access, "invoices")) return { error: "forbidden" };
  if (!PAYMENT_METHODS.includes(data.method)) return { error: "invalid" };
  const amount = round2(Number(data.amount));
  if (!(amount > 0)) return { error: "invalid" };
  const when = pastDayInstant(data.paidOn, access.clinic.timezone);
  if (!when.ok) return { error: "bad_date" };

  return inClinic(access, async (c) => {
    if (!(await mayTouchInvoice(c, access, data.invoiceId))) return { error: "not_found" };
    const inv = (
      await c.query(
        `select id, patient_id, total, amount_paid, status from invoices
         where id = $1 and clinic_id = $2 for update`,
        [data.invoiceId, access.clinicId]
      )
    ).rows[0];
    if (!inv || inv.status === "void") return { error: "not_found" };
    if (amount > Number(inv.total) - Number(inv.amount_paid) + 0.001) return { error: "overpay" };

    await applyPayment(c, access, inv, { amount, method: data.method, reference: data.reference, paidAt: when.at });
    revalidatePath(`/c/${slug}/invoices`);
    return {};
  });
}

/**
 * A payment from the patient, toward whatever they owe.
 *
 * A treatment is billed once, whole, and paid off over the visits (Yamen,
 * 2026-10-17: "the patient can pay on multiple visits from the whole treatment
 * price"). At each visit the desk takes what the patient hands over, without
 * hunting for the invoice it belongs to: it goes on the patient's open
 * invoices, the oldest first, as one payment row per invoice it reaches —
 * every payment belongs to an invoice, and each is recorded exactly as a
 * payment on that invoice would be. More than they owe is refused before
 * anything is written.
 *
 * Only the invoices this member may act on: a doctor who sees their own
 * invoices takes payments toward those alone.
 *
 * `family` (0127): toward what the patient's whole family owes — a mother
 * paying for her children at once. The same oldest-first rule across every
 * member's invoices, each payment still on its own invoice and its own
 * patient, so each child's file says what was paid for them.
 */
export async function recordPatientPaymentAction(
  slug: string,
  data: { patientId: string; amount: number; method: string; reference: string; paidOn?: string | null; family?: boolean }
): Promise<{ error?: string; paid?: { invoiceId: string; number: string; amount: number; settled: boolean; patientName?: string }[] }> {
  const access = await requireClinic(slug);
  if (!can(access, "invoices")) return { error: "forbidden" };
  if (!isUuid(data.patientId)) return { error: "not_found" };
  if (!PAYMENT_METHODS.includes(data.method)) return { error: "invalid" };
  const amount = round2(Number(data.amount));
  if (!(amount > 0)) return { error: "invalid" };
  const when = pastDayInstant(data.paidOn, access.clinic.timezone);
  if (!when.ok) return { error: "bad_date" };

  return inClinic(access, async (c) => {
    const scope = invoiceScopeSql(access, "i", 3);
    // The patient alone, or every member of their family (0127).
    const whose = data.family
      ? `i.patient_id in (select m.id from patients m join patients p on p.family_id = m.family_id
                            where p.id = $2 and m.clinic_id = $1 and m.merged_into is null)`
      : `i.patient_id = $2`;
    const open = (
      await c.query(
        `select i.id, i.number, i.patient_id, i.total, i.amount_paid,
                (select full_name from patients where id = i.patient_id) as patient_name
           from invoices i
          where i.clinic_id = $1 and ${whose}
            and i.status in ('draft', 'sent', 'partially_paid') and i.credit_note_of is null
            and i.total > i.amount_paid${scope.sql}
          order by i.issue_date, i.created_at, i.id
          for update of i`,
        [access.clinicId, data.patientId, ...scope.params]
      )
    ).rows as { id: string; number: string; patient_id: string; total: string; amount_paid: string; patient_name: string }[];
    const owed = round2(open.reduce((s, i) => s + Number(i.total) - Number(i.amount_paid), 0));
    if (!open.length) return { error: "nothing_due" };
    if (amount > owed + 0.001) return { error: "overpay" };

    const paid: { invoiceId: string; number: string; amount: number; settled: boolean; patientName?: string }[] = [];
    let left = amount;
    for (const inv of open) {
      if (left <= 0) break;
      const remaining = round2(Number(inv.total) - Number(inv.amount_paid));
      const slice = Math.min(left, remaining);
      if (slice <= 0) continue;
      await applyPayment(c, access, inv, { amount: slice, method: data.method, reference: data.reference, paidAt: when.at });
      // Settled by this payment: the desk is offered its receipt then and there.
      paid.push({
        invoiceId: inv.id,
        number: inv.number,
        amount: slice,
        settled: slice >= remaining - 0.001,
        ...(data.family ? { patientName: inv.patient_name } : {}),
      });
      left = round2(left - slice);
    }
    revalidatePath(`/c/${slug}/invoices`);
    for (const id of new Set([data.patientId, ...open.map((i) => i.patient_id)])) revalidatePath(`/c/${slug}/patients/${id}`);
    return { paid };
  });
}

/**
 * The insurance side of an invoice: who is being claimed from, how much of it
 * they cover, and where that claim has got to.
 *
 * Kept apart from the line items on purpose. The amount a company agrees to
 * cover arrives days after the work is priced, and editing the invoice to record
 * it would change what the patient was shown.
 */
export async function setInvoiceInsuranceAction(
  slug: string,
  invoiceId: string,
  data: { insurerId?: string | null; insurerAmount?: number; claimStatus?: string; claimRef?: string }
): Promise<{ error?: string }> {
  const access = await requireClinic(slug);
  // The invoice and the insurer both: this edits a claim on an invoice.
  if (!can(access, "invoices") || !can(access, "insurance")) return { error: "forbidden" };
  const STATUSES = ["none", "to_submit", "submitted", "approved", "rejected", "paid"];
  if (data.claimStatus && !STATUSES.includes(data.claimStatus)) return { error: "bad_status" };

  return inClinic(access, async (c) => {
    if (!(await mayTouchInvoice(c, access, invoiceId))) return { error: "not_found" };
    const inv = (
      await c.query(
        // Locked, so the filing cannot start between this read and the write below.
        `select total, insurer_amount, einvoice_status from invoices
          where id = $1 and clinic_id = $2 for update`,
        [invoiceId, access.clinicId]
      )
    ).rows[0];
    if (!inv) return { error: "not_found" };

    if (data.insurerId) {
      const ok = await c.query(`select 1 from insurers where id = $1 and clinic_id = $2`, [
        data.insurerId,
        access.clinicId,
      ]);
      if (!ok.rowCount) return { error: "unknown_insurer" };
    }
    // A company cannot cover more than the invoice is for; letting it would make
    // the patient's share negative and the claim unarguable.
    const amount = Math.max(0, Math.min(Number(data.insurerAmount ?? 0), Number(inv.total)));

    /*
      The split is part of what is filed with JoFotara: the patient's document
      carries only the patient's share. Once that document is with ISTD, or on
      its way, moving the split would leave the tax authority holding a figure
      the clinic no longer agrees with. The way back is the one ISTD offers —
      cancel the invoice, which raises a credit note, and issue it again. The
      claim's status and reference are not money, and stay editable.
    */
    if (
      (inv.einvoice_status === "submitted" || inv.einvoice_status === "pending") &&
      round2(amount) !== round2(Number(inv.insurer_amount ?? 0))
    ) {
      return { error: "einvoice_split_locked" };
    }

    await c.query(
      `update invoices
          set insurer_id = coalesce($3, insurer_id),
              insurer_amount = $4,
              claim_status = coalesce($5, claim_status),
              claim_ref = coalesce($6, claim_ref),
              claim_submitted_at = case
                when $5 = 'submitted' and claim_submitted_at is null then now()
                else claim_submitted_at end
        where id = $1 and clinic_id = $2`,
      [
        invoiceId,
        access.clinicId,
        data.insurerId ?? null,
        amount,
        data.claimStatus ?? null,
        data.claimRef ?? null,
      ]
    );
    await audit(c, {
      clinicId: access.clinicId,
      userId: access.session.user.id,
      impersonatedBy: access.session.impersonatedBy,
      action: "invoice.insurance",
      entity: "invoice",
      entityId: invoiceId,
      detail: { claimStatus: data.claimStatus, insurerAmount: amount },
    });
    revalidatePath(`/c/${slug}/invoices/${invoiceId}`);
    return {};
  });
}

/**
 * Cancelling an invoice.
 *
 * An invoice that was never filed is simply marked void, as it always was. One
 * that has been filed cannot be — a tax authority has it, and ISTD offers no
 * delete. The only way back is a credit note referencing the original, so that
 * is what this raises: a second document, mirroring the lines, filed the same
 * way. Both stay on the books, which is the point of the mechanism.
 *
 * It does not touch the payment ledger. `payments.amount > 0` forbids a negative
 * row, so a refund is a separate thing this product still does not do; saying so
 * plainly is better than a half-reversal that makes the balance lie.
 */
/**
 * A receipt for a settled invoice.
 *
 * Offered only once the invoice is paid in full, which is the clinic's choice
 * and not an accident of the schema: a part-paid invoice produces no document
 * here, and the balance is what the invoice itself already shows.
 *
 * Two things this must never do, both of which would be easy to add by copying
 * `sendInvoiceAction` a line too far:
 *
 *   - **It is never filed with JoFotara.** The e-invoice is the invoice. A
 *     receipt acknowledges money against a document ISTD already holds, and
 *     filing it would report the same sale twice.
 *   - **It never emits `invoice_sent`.** That trigger hangs chasing automations
 *     off it, and chasing somebody for money they have already paid is the exact
 *     phone call this feature exists to prevent.
 *
 * The number is allocated once, lazily, and reused on every re-send — a patient
 * who is sent their receipt twice has one receipt, not two.
 */
async function ensureReceipt(
  c: PoolClient,
  clinicId: string,
  invoiceId: string
): Promise<{ number: string; token: string } | { error: string }> {
  const inv = (
    await c.query(
      `select id, status, receipt_number, receipt_token from invoices
        where id = $1 and clinic_id = $2 for update`,
      [invoiceId, clinicId]
    )
  ).rows[0];
  if (!inv) return { error: "not_found" };
  if (inv.status !== "paid") return { error: "not_settled" };

  if (inv.receipt_number && inv.receipt_token) {
    return { number: inv.receipt_number as string, token: inv.receipt_token as string };
  }
  const { seq, number } = await nextReceiptNumber(c, clinicId);
  const r = await c.query(
    `update invoices
        set receipt_seq = $3, receipt_number = $4,
            receipt_token = coalesce(receipt_token, encode(gen_random_bytes(16), 'hex')),
            receipt_issued_at = coalesce(receipt_issued_at, now())
      where id = $1 and clinic_id = $2
      returning receipt_token`,
    [invoiceId, clinicId, seq, number]
  );
  return { number, token: r.rows[0].receipt_token as string };
}

/** Sends it on WhatsApp, as a PDF, the same way an invoice goes out. */
export async function sendReceiptAction(
  slug: string,
  invoiceId: string
): Promise<{ error?: string }> {
  const access = await requireClinic(slug);
  if (!can(access, "invoices")) return { error: "forbidden" };

  const pre = await inClinic(access, async (c) => {
    if (!(await mayTouchInvoice(c, access, invoiceId))) return { error: "not_found" as const };
    const r = await ensureReceipt(c, access.clinicId, invoiceId);
    if ("error" in r) return r;
    const row = (
      await c.query(
        // Aliased: spreading this over the receipt's own fields would otherwise
        // have the invoice's number quietly overwrite the receipt's.
        `select i.amount_paid, i.currency, i.number as invoice_number,
                patient_reach_phone(p.id) as phone_e164, cl.name, cl.name_ar, cl.default_locale,
                coalesce(ws.status = 'connected', false) as wa_connected
           from invoices i
           join patients p on p.id = i.patient_id
           join clinics cl on cl.id = i.clinic_id
           left join whatsapp_sessions ws on ws.clinic_id = i.clinic_id
          where i.id = $1 and i.clinic_id = $2`,
        [invoiceId, access.clinicId]
      )
    ).rows[0];
    return { ...r, ...row };
  });
  if ("error" in pre) return { error: pre.error as string };
  if (!pre.phone_e164) return { error: "no_phone" };
  if (!pre.wa_connected) return { error: "wa_disconnected" };

  // Rendered outside the transaction, as the invoice is: Chromium visits the
  // public page over HTTP and holding a connection open for it is how a slow
  // render becomes a database problem.
  let pdfPath: string | null = null;
  try {
    const base = process.env.APP_URL || "http://localhost:3000";
    const pdf = await renderUrlToPdf(invoicePrintUrl(base, "rcp", pre.token));
    const saved = await saveFile(access.clinicId, "receipts", `${pre.number}.pdf`, pdf);
    pdfPath = saved.storagePath;
  } catch (e) {
    console.error("receipt pdf failed", e);
    return { error: "pdf_failed" };
  }

  return inClinic(access, async (c) => {
    const base = process.env.APP_URL || "http://localhost:3000";
    const isAr = pre.default_locale !== "en";
    const body = (
      await systemMessage(c, {
        clinicId: access.clinicId,
        key: "receipt_sent",
        lang: isAr ? "ar" : "en",
        vars: {
          "clinic.name": isAr ? pre.name_ar || pre.name : pre.name,
          "receipt.number": pre.number,
          "invoice.number": pre.invoice_number,
          "receipt.total": `${Number(pre.amount_paid).toFixed(2)} ${pre.currency}`,
          "receipt.link": `${base}/rcp/${pre.token}`,
        },
      })
    ).body;

    await queueWhatsAppMessage(c, {
      clinicId: access.clinicId,
      phoneE164: pre.phone_e164,
      senderKind: "staff",
      senderUserId: access.session.user.id,
      body,
      msgType: "document",
      mediaPath: pdfPath,
      mediaName: `${pre.number}.pdf`,
      mediaMime: "application/pdf",
    });
    await c.query(
      `update invoices set receipt_pdf_path = $3, receipt_sent_at = now()
        where id = $1 and clinic_id = $2`,
      [invoiceId, access.clinicId, pdfPath]
    );
    await audit(c, {
      clinicId: access.clinicId,
      userId: access.session.user.id,
      impersonatedBy: access.session.impersonatedBy,
      action: "receipt.send",
      entity: "invoice",
      entityId: invoiceId,
      detail: { receipt: pre.number },
    });
    revalidatePath(`/c/${slug}/invoices/${invoiceId}`);
    return {};
  });
}

export async function voidInvoiceAction(
  slug: string,
  invoiceId: string,
  reason = ""
): Promise<{ error?: string; creditNoteId?: string }> {
  const access = await requireClinic(slug);
  if (!can(access, "invoices.void")) return { error: "forbidden" };
  const why = String(reason).slice(0, 300);

  return inClinic(access, async (c) => {
    if (!(await mayTouchInvoice(c, access, invoiceId))) return { error: "not_found" };
    const inv = (
      await c.query(
        `select * from invoices where id = $1 and clinic_id = $2 and status <> 'void' for update`,
        [invoiceId, access.clinicId]
      )
    ).rows[0];
    if (!inv) return { error: "not_found" };

    // Filed and stamped: mid-flight is not a state we can correct from, because
    // we do not yet know what ISTD has. Ask them to wait rather than raising a
    // credit note against a document that may not exist at the other end.
    if (inv.einvoice_status === "pending") return { error: "einvoice_pending" };

    await c.query(
      `update invoices set status = 'void', void_reason = $3, voided_at = now()
        where id = $1 and clinic_id = $2`,
      [invoiceId, access.clinicId, why]
    );

    let creditNoteId: string | undefined;
    if (inv.einvoice_status === "submitted") {
      const { seq, number } = await nextInvoiceNumber(c, access.clinicId);
      const note = await c.query(
        /*
          A document in its own right: its own number, its own place in the
          clinic's sequence, its own submission. `credit_note_of` is what ties
          the pair together for both the tax authority and the person reading it.
          Marked paid from the start — it settles nothing and is owed by nobody.

          `file_einvoice` is hard-coded true rather than copied from the original.
          This branch only runs when the original was submitted, and a credit
          note is the only way ISTD accepts a correction: an unfiled one would
          leave the tax authority holding a sale the clinic has cancelled.
        */
        `insert into invoices (clinic_id, patient_id, appointment_id, seq, number, currency,
                               subtotal, discount_amount, tax_rate, tax_amount, total, amount_paid,
                               notes, created_by, title, file_einvoice,
                               issue_date, credit_note_of, void_reason, status)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $11, $12, $13, $14, true,
                 ((now() at time zone (select timezone from clinics where id = $1)))::date,
                 $15, $16, 'paid')
         returning id`,
        [
          access.clinicId, inv.patient_id, inv.appointment_id, seq, number, inv.currency,
          inv.subtotal, inv.discount_amount, inv.tax_rate, inv.tax_amount, inv.total,
          inv.notes, access.session.user.id, inv.title, invoiceId, why,
        ]
      );
      creditNoteId = note.rows[0].id as string;
      await c.query(
        `insert into invoice_items (clinic_id, invoice_id, service_id, description, qty, unit_price, amount,
                                    discount_amount, tax_category, tax_rate, tax_amount, sort, fee_code)
         select clinic_id, $2, service_id, description, qty, unit_price, amount,
                discount_amount, tax_category, tax_rate, tax_amount, sort, fee_code
           from invoice_items where invoice_id = $1`,
        [invoiceId, creditNoteId]
      );
      /*
        The attribution is mirrored too, because the lines are mirrored and a
        record of who did the work is history rather than money. It changes no
        figure: a credit note carries no payment rows, so nothing can be earned
        against it, and the earnings query excludes `credit_note_of` besides.
        `sort` is the join, being unique within an invoice by construction.
      */
      await c.query(
        `insert into invoice_line_doctors (invoice_item_id, clinic_id, doctor_member_id, commission_percent, costs_rule)
         select ni.id, ni.clinic_id, d.doctor_member_id, d.commission_percent, d.costs_rule
           from invoice_items ni
           join invoice_items oi on oi.invoice_id = $1 and oi.sort = ni.sort
           join invoice_line_doctors d on d.invoice_item_id = oi.id
          where ni.invoice_id = $2`,
        [invoiceId, creditNoteId]
      );
      await enqueueEinvoiceSubmit(c, access.clinicId, creditNoteId, "credit_note");
    }

    await audit(c, {
      clinicId: access.clinicId,
      userId: access.session.user.id,
      impersonatedBy: access.session.impersonatedBy,
      action: "invoice.void",
      entity: "invoice",
      entityId: invoiceId,
      detail: { reason: why, creditNoteId: creditNoteId ?? null },
    });
    revalidatePath(`/c/${slug}/invoices`);
    return { creditNoteId };
  });
}

/**
 * Deleting a cancelled invoice, for good.
 *
 * Asked for by the clinic (Yamen, 2026-10-14): cancelled invoices crowd the
 * list long after anybody needs them. What may go is `DELETABLE_INVOICE_SQL` —
 * cancelled, never filed. The same capability as cancelling: whoever may take
 * an invoice off the books may clear it away once it is off them.
 *
 * Its lines, payments and the chart's link to them go with it (the foreign keys
 * cascade). A cancelled invoice's payments already counted for nothing, so no
 * figure moves. The audit row keeps what it was, since the invoice itself is gone.
 */
export async function deleteInvoiceAction(slug: string, invoiceId: string): Promise<{ error?: string }> {
  const access = await requireClinic(slug);
  if (!can(access, "invoices.void")) return { error: "forbidden" };
  if (!isUuid(invoiceId)) return { error: "not_found" };

  return inClinic(access, async (c) => {
    if (!(await mayTouchInvoice(c, access, invoiceId))) return { error: "not_found" };
    const inv = (
      await c.query(
        `select i.number, i.total, i.patient_id, i.status, ${DELETABLE_INVOICE_SQL} as deletable
           from invoices i where i.id = $1 and i.clinic_id = $2 for update`,
        [invoiceId, access.clinicId]
      )
    ).rows[0];
    if (!inv) return { error: "not_found" };
    if (inv.status !== "void") return { error: "not_cancelled" };
    if (!inv.deletable) return { error: "filed" };
    const paid = (
      await c.query(`select coalesce(sum(amount), 0) as paid, count(*)::int as n from payments where invoice_id = $1`, [invoiceId])
    ).rows[0];

    await c.query(`delete from invoices where id = $1 and clinic_id = $2`, [invoiceId, access.clinicId]);
    await audit(c, {
      clinicId: access.clinicId,
      userId: access.session.user.id,
      impersonatedBy: access.session.impersonatedBy,
      action: "invoice.delete",
      entity: "invoice",
      entityId: invoiceId,
      detail: { number: inv.number, total: inv.total, patientId: inv.patient_id, payments: paid.n, paid: paid.paid },
    });
    revalidatePath(`/c/${slug}/invoices`);
    revalidatePath(`/c/${slug}/patients/${inv.patient_id}`);
    return {};
  });
}

/**
 * An invoice made by mistake, deleted from where it was made: the chart's
 * Billed list (Yamen, 2026-10-19: "have the ability to delete them").
 *
 * Without cancelling it first, but only while nothing depends on it: no
 * payment on it (money taken is cancelled from the invoice, a decision with
 * its own record), never filed with JoFotara and no credit note pointing at
 * it (the tax authority holds those), and not a credit note itself. Its lines
 * and their links to the chart go with it, so its treatments are back on
 * Ready to bill. Gated like deleting a cancelled invoice.
 */
export async function deleteBilledInvoiceAction(slug: string, invoiceId: string): Promise<{ error?: string }> {
  const access = await requireClinic(slug);
  if (!can(access, "invoices.void")) return { error: "forbidden" };
  if (!isUuid(invoiceId)) return { error: "not_found" };

  return inClinic(access, async (c) => {
    if (!(await mayTouchInvoice(c, access, invoiceId))) return { error: "not_found" };
    const inv = (
      await c.query(
        `select i.number, i.total, i.patient_id, i.status, i.credit_note_of, i.einvoice_status,
                exists (select 1 from invoices cn where cn.credit_note_of = i.id) as has_credit_note,
                exists (select 1 from payments p where p.invoice_id = i.id) as has_payments
           from invoices i where i.id = $1 and i.clinic_id = $2 for update`,
        [invoiceId, access.clinicId]
      )
    ).rows[0];
    if (!inv) return { error: "not_found" };
    if (inv.credit_note_of || inv.has_credit_note || ["submitted", "pending"].includes(inv.einvoice_status)) return { error: "filed" };
    if (inv.has_payments) return { error: "has_payments" };

    await c.query(`delete from invoices where id = $1 and clinic_id = $2`, [invoiceId, access.clinicId]);
    await audit(c, {
      clinicId: access.clinicId,
      userId: access.session.user.id,
      impersonatedBy: access.session.impersonatedBy,
      action: "invoice.delete",
      entity: "invoice",
      entityId: invoiceId,
      detail: { number: inv.number, total: inv.total, patientId: inv.patient_id, status: inv.status, unpaid: true },
    });
    revalidatePath(`/c/${slug}/invoices`);
    revalidatePath(`/c/${slug}/patients/${inv.patient_id}`);
    return {};
  });
}

/**
 * Chart work taken off Ready to bill (Yamen, 2026-10-28: "add a delete
 * option"). Reception decides what is billed, not what was done: the
 * treatment stays on the patient's chart — the clinical record is the
 * doctor's, and leaves it only by being voided there — and is set at no
 * charge, which is what keeps it off every Ready to bill (dueSql: not free).
 * A price can be set on it again from the chart, and it is back.
 *
 * Only while it is on no invoice that stands; a doctor who sees only their own
 * invoices takes off only their own work. Dental and face work alike.
 *
 * One item or a patient's whole list at once (2026-11-02: "a faster delete
 * button"): no confirm box on the desk any more, an Undo instead —
 * restoreToBillingAction.
 */
export async function removeFromBillingAction(slug: string, markIds: string | string[]): Promise<{ error?: string; removed?: string[] }> {
  const access = await requireClinic(slug);
  if (!can(access, "invoices")) return { error: "forbidden" };
  const ids = [...new Set(Array.isArray(markIds) ? markIds : [markIds])];
  if (!ids.length || ids.length > 100 || !ids.every(isUuid)) return { error: "not_found" };
  const own = ownInvoicesOnly(access);

  return inClinic(access, async (c) => {
    const marks = (
      await c.query(
        `select id, patient_id, treatment_key, fee, fee_manual, performed_by from chart_marks
          where id = any($1::uuid[]) and clinic_id = $2 and voided_at is null and kind = 'procedure' for update`,
        [ids, access.clinicId]
      )
    ).rows.filter((m) => !own || m.performed_by === access.memberId);
    if (!marks.length) return { error: "not_found" };
    const billed = new Set((await loadBilled(c, access.clinicId, marks.map((m) => m.id))).filter((b) => b.qty > 0).map((b) => b.markId));
    const free = marks.filter((m) => !billed.has(m.id));
    if (!free.length) return { error: "billed" };
    for (const m of free) {
      await c.query(`update chart_marks set fee = 0, fee_manual = true where id = $1`, [m.id]);
      await c.query(`insert into chart_mark_events (clinic_id, mark_id, action, by_user, reason) values ($1, $2, 'fee', $3, '0')`, [
        access.clinicId,
        m.id,
        access.session.user.id,
      ]);
      await audit(c, {
        clinicId: access.clinicId,
        userId: access.session.user.id,
        impersonatedBy: access.session.impersonatedBy,
        action: "chart.mark.no_charge",
        entity: "patient",
        entityId: m.patient_id,
        // What it cost before, so Undo puts exactly that back.
        detail: { mark: m.id, treatment: m.treatment_key, was: m.fee == null ? null : Number(m.fee), wasManual: !!m.fee_manual },
      });
    }
    revalidatePath(`/c/${slug}/invoices`);
    return { removed: free.map((m) => m.id) };
  });
}

/**
 * Undo of the above: the price each item had before this member took it off
 * Ready to bill, read back from the record of taking it off — never a price
 * the browser names. Only for what this member took off in the last half hour
 * and nobody has priced since.
 */
export async function restoreToBillingAction(slug: string, markIds: string[]): Promise<{ error?: string; restored?: number }> {
  const access = await requireClinic(slug);
  if (!can(access, "invoices")) return { error: "forbidden" };
  const ids = [...new Set(markIds)];
  if (!ids.length || ids.length > 100 || !ids.every(isUuid)) return { error: "not_found" };

  return inClinic(access, async (c) => {
    const rows = (
      await c.query(
        `select distinct on (a.detail->>'mark') a.detail->>'mark' as mark_id, a.detail->>'was' as was,
                coalesce((a.detail->>'wasManual')::boolean, a.detail->>'was' is not null) as was_manual
           from audit_log a
           join chart_marks m on m.id::text = a.detail->>'mark' and m.clinic_id = a.clinic_id
          where a.clinic_id = $1 and a.user_id = $2 and a.action = 'chart.mark.no_charge'
            and a.detail->>'mark' = any($3::text[]) and a.created_at > now() - interval '30 minutes'
            and m.fee = 0 and m.fee_manual and m.voided_at is null
          order by a.detail->>'mark', a.created_at desc`,
        [access.clinicId, access.session.user.id, ids]
      )
    ).rows;
    for (const r of rows) {
      const was = r.was == null ? null : Number(r.was);
      await c.query(`update chart_marks set fee = $2, fee_manual = $3 where id = $1 and clinic_id = $4`, [
        r.mark_id,
        was,
        was == null ? false : !!r.was_manual,
        access.clinicId,
      ]);
      await c.query(`insert into chart_mark_events (clinic_id, mark_id, action, by_user, reason) values ($1, $2, 'fee', $3, $4)`, [
        access.clinicId,
        r.mark_id,
        access.session.user.id,
        was == null ? "list" : String(was),
      ]);
    }
    if (rows.length) {
      await audit(c, {
        clinicId: access.clinicId,
        userId: access.session.user.id,
        impersonatedBy: access.session.impersonatedBy,
        action: "chart.mark.charge_restored",
        entity: "chart_mark",
        entityId: rows[0].mark_id,
        detail: { marks: rows.map((r) => r.mark_id) },
      });
    }
    revalidatePath(`/c/${slug}/invoices`);
    return { restored: rows.length };
  });
}

/**
 * Every cancelled invoice this member may touch, at once — the list's "Delete
 * cancelled invoices". Filed ones stay, by `DELETABLE_INVOICE_SQL`; a doctor
 * who sees only their own invoices clears only their own.
 */
export async function deleteCancelledInvoicesAction(slug: string): Promise<{ error?: string; deleted?: number }> {
  const access = await requireClinic(slug);
  if (!can(access, "invoices.void")) return { error: "forbidden" };

  return inClinic(access, async (c) => {
    const scope = invoiceScopeSql(access, "i", 2);
    // Only the ones under the chip: today's alone for a today-only member.
    const day = invoiceDaySql(access, "i", 2 + scope.params.length);
    const gone = await c.query(
      `delete from invoices i
        where i.clinic_id = $1 and ${DELETABLE_INVOICE_SQL}${scope.sql}${day.sql}
        returning i.id, i.number, i.total`,
      [access.clinicId, ...scope.params, ...day.params]
    );
    if (gone.rowCount) {
      await audit(c, {
        clinicId: access.clinicId,
        userId: access.session.user.id,
        impersonatedBy: access.session.impersonatedBy,
        action: "invoice.delete_cancelled",
        entity: "invoice",
        detail: { count: gone.rowCount, invoices: gone.rows.map((r) => ({ id: r.id, number: r.number, total: r.total })) },
      });
    }
    revalidatePath(`/c/${slug}/invoices`);
    return { deleted: gone.rowCount ?? 0 };
  });
}

/**
 * Renaming an invoice.
 *
 * Its own small action rather than a general invoice patch, because the title is
 * the only thing on a raised invoice that is safe to change. Every other field
 * is either money the patient has been shown or something a tax authority may
 * already hold.
 */
export async function setInvoiceTitleAction(
  slug: string,
  invoiceId: string,
  title: string
): Promise<{ error?: string }> {
  const access = await requireClinic(slug);
  if (!can(access, "invoices")) return { error: "forbidden" };
  const value = String(title ?? "").trim().slice(0, 120);

  return inClinic(access, async (c) => {
    if (!(await mayTouchInvoice(c, access, invoiceId))) return { error: "not_found" };
    const r = await c.query(
      `update invoices set title = $3 where id = $1 and clinic_id = $2 and status <> 'void'
       returning number`,
      [invoiceId, access.clinicId, value]
    );
    if (!r.rowCount) return { error: "not_found" };
    await audit(c, {
      clinicId: access.clinicId,
      userId: access.session.user.id,
      impersonatedBy: access.session.impersonatedBy,
      action: "invoice.title",
      entity: "invoice",
      entityId: invoiceId,
      detail: { title: value },
    });
    revalidatePath(`/c/${slug}/invoices/${invoiceId}`);
    return {};
  });
}

/**
 * Whether this invoice goes to JoFotara, decided per invoice.
 *
 * Turning it **on** files it there and then, rather than waiting for the next
 * payment or the nightly sweep: somebody who just said "yes, report this one"
 * has asked for it to be reported, and a switch that only takes effect at 4am
 * reads as a switch that did nothing.
 *
 * Turning it **off** is only possible while ISTD has not been told. Once an
 * invoice is submitted the tax authority holds it and the way back is a credit
 * note, not a checkbox; once it is mid-flight we do not yet know which of those
 * two states we are in. A filing that failed can be switched off, because a
 * failure means nothing was recorded at the other end.
 */
export async function setInvoiceFilingAction(
  slug: string,
  invoiceId: string,
  fileIt: boolean
): Promise<{ error?: string; queued?: boolean }> {
  const access = await requireClinic(slug);
  if (!can(access, "invoices")) return { error: "forbidden" };

  return inClinic(access, async (c) => {
    if (!(await mayTouchInvoice(c, access, invoiceId))) return { error: "not_found" };
    const inv = (
      await c.query(
        `select id, status, einvoice_status from invoices
          where id = $1 and clinic_id = $2 for update`,
        [invoiceId, access.clinicId]
      )
    ).rows[0];
    if (!inv) return { error: "not_found" };
    if (inv.status === "void") return { error: "voided" };
    if (!fileIt && inv.einvoice_status === "submitted") return { error: "already_filed" };
    if (!fileIt && inv.einvoice_status === "pending") return { error: "einvoice_pending" };

    await c.query(`update invoices set file_einvoice = $3 where id = $1 and clinic_id = $2`, [
      invoiceId,
      access.clinicId,
      fileIt,
    ]);

    let queued = false;
    if (fileIt) {
      const settings = await loadEinvoiceSettings(c, access.clinicId);
      // A draft has not been issued yet; it is filed when it is sent or paid,
      // the same as one that was never opted out.
      if (isReady(settings) && inv.status !== "draft") {
        queued =
          inv.einvoice_status === "failed"
            ? await requeueEinvoiceSubmit(c, access.clinicId, invoiceId)
            : await enqueueEinvoiceSubmit(c, access.clinicId, invoiceId, "manual");
      }
    }

    await audit(c, {
      clinicId: access.clinicId,
      userId: access.session.user.id,
      impersonatedBy: access.session.impersonatedBy,
      action: "invoice.filing",
      entity: "invoice",
      entityId: invoiceId,
      detail: { fileEinvoice: fileIt, queued },
    });
    revalidatePath(`/c/${slug}/invoices/${invoiceId}`);
    return { queued };
  });
}

/** Re-files an invoice whose submission failed, from the button on its page. */
export async function retryEinvoiceAction(
  slug: string,
  invoiceId: string
): Promise<{ error?: string }> {
  const access = await requireClinic(slug);
  if (!can(access, "invoices")) return { error: "forbidden" };
  const ok = await inClinic(access, async (c) =>
    (await mayTouchInvoice(c, access, invoiceId))
      ? requeueEinvoiceSubmit(c, access.clinicId, invoiceId)
      : false
  );
  revalidatePath(`/c/${slug}/invoices/${invoiceId}`);
  return ok ? {} : { error: "not_retryable" };
}
