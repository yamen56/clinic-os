import type { Company, ServiceSupplies, StockProduct } from "@/lib/stock";

/** A company with its phone as WhatsApp reads it, worked out on the server in the clinic's country. */
export type CompanyRow = Company & { phoneE164: string | null };

/** What every stock action answers: the lists as they now stand, or why not. */
export type Answer = {
  products?: StockProduct[];
  companies?: Company[];
  services?: ServiceSupplies[];
  error?: string;
  outcome?: "deleted" | "archived";
  expenseKept?: boolean;
  billKept?: boolean;
  moveId?: string;
  changed?: number;
};

/** A typed number, or nothing when the box is empty. */
export const num = (s: string) => (s.trim() === "" ? null : Number(s));

export const addDays = (iso: string, n: number) => {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

/**
 * A move's reason in the reader's words. Stored as the ledger writes it —
 * "waste: dropped on the floor", "voided" — the known part is translated and a
 * note typed after it is kept as it was written.
 */
export function reasonText(reason: string, words: Record<string, string>): string {
  if (!reason) return "";
  const at = reason.indexOf(": ");
  const key = at < 0 ? reason : reason.slice(0, at);
  const note = at < 0 ? "" : reason.slice(at + 2);
  const said = words[key] ?? key;
  return note ? `${said}: ${note}` : said;
}
