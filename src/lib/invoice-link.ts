import { printKeyFor, verifyPrintKeyFor } from "./print-token";

/**
 * How long an invoice or receipt link keeps working in a HIPAA-mode clinic
 * (0132), counted from the last thing that happened to it: issued, or paid.
 *
 * The link names the patient and what they were treated for, and it sits in
 * a WhatsApp chat that can be forwarded or read over a shoulder for years. A
 * settled bill has done its job after three months; one still owed keeps its
 * link for as long as it is owed, since that is how the patient pays it.
 */
export const HIPAA_INVOICE_LINK_DAYS = 90;

/** Postgres: true when the invoice row `i` (joined to clinic `cl`) has run out. */
export const INVOICE_LINK_EXPIRED_SQL = `(
  coalesce(cl.hipaa_mode, false)
  and (i.status = 'void' or i.amount_paid >= i.total)
  and greatest(i.created_at, coalesce((select max(pp.paid_at) from payments pp where pp.invoice_id = i.id), i.created_at))
      < now() - interval '${HIPAA_INVOICE_LINK_DAYS} days'
)`;

/** Postgres: the same for a receipt, which only exists once the invoice is settled. */
export const RECEIPT_LINK_EXPIRED_SQL = `(
  coalesce(cl.hipaa_mode, false)
  and greatest(coalesce(i.receipt_issued_at, i.created_at),
               coalesce((select max(pp.paid_at) from payments pp where pp.invoice_id = i.id), i.created_at))
      < now() - interval '${HIPAA_INVOICE_LINK_DAYS} days'
)`;

type Kind = "inv" | "rcp";

/**
 * The page Chromium renders a PDF from. It carries a five-minute print key, so
 * the clinic can still print an old invoice whose patient link has run out.
 */
export function invoicePrintUrl(base: string, kind: Kind, token: string): string {
  const { exp, sig } = printKeyFor(token, `${kind}-print`);
  return `${base}/${kind}/${token}?print=1&exp=${exp}&sig=${encodeURIComponent(sig)}`;
}

/** Whether a request carries a print key for this very link. */
export function invoicePrintKeyValid(
  kind: Kind,
  token: string,
  exp: string | undefined,
  sig: string | undefined
): boolean {
  return verifyPrintKeyFor(token, `${kind}-print`, exp, sig, [`${kind}-print`]);
}
