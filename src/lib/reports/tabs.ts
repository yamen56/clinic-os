import { REPORT_AREA_CAPS, type CapabilityMap, type MemberRole } from "../permissions";

/**
 * Which reports a member can open (2026-12-03).
 *
 * One list, in the style of lib/finance: the sidebar entry needs the first
 * tab a member can open, the strip needs the whole list, and every page and
 * export route needs to know whether its own tab is on it. Derived in three
 * places they would drift, and the failure is a link into a redirect.
 *
 * Pure and importable from a client component: no database, no headers.
 *
 *   overview      what needs attention, and one card per area — only for a
 *                 member who can read two or more of the clinic's areas
 *   mine          a doctor's own work; `reports` alone, plus being a doctor
 *   appointments  the diary: booked, attended, missed, cancelled, busy hours
 *   patients      who is new, who comes back, who is slipping away
 *   treatments    work done, planned and not booked, done and not billed
 *   money         the old Finance → Analytics (`invoices.analytics`)
 *   team          each doctor side by side, and the desk's work
 *   messages      WhatsApp: delivered, failed, replies, reminders
 *   branches      the clinic's branches side by side (decided server-side)
 */
export type ReportTab =
  | "overview"
  | "mine"
  | "appointments"
  | "patients"
  | "treatments"
  | "money"
  | "team"
  | "messages"
  | "branches";

export type ReportViewer = {
  caps: CapabilityMap;
  role: MemberRole;
  /** Null for an agency admin on a support visit — who has no work of their own. */
  memberId: string | null;
  /** Two or more branches this member may read the money of. The server knows; the shell need not. */
  branches?: boolean;
};

/** Every report path, whoever may open it — for the sidebar's active state. */
export const REPORTS_PREFIX = "/reports";

export function reportTabs(v: ReportViewer): ReportTab[] {
  const out: ReportTab[] = [];
  const areas = REPORT_AREA_CAPS.filter((k) => v.caps[k]).length;
  const mine = !!v.caps.reports && v.role === "doctor" && !!v.memberId;
  if (areas >= 2) out.push("overview");
  if (mine) out.push("mine");
  if (v.caps["reports.appointments"]) out.push("appointments", "patients");
  if (v.caps["reports.treatments"]) out.push("treatments");
  if (v.caps["invoices.analytics"]) out.push("money");
  if (v.caps["reports.team"]) out.push("team");
  if (v.caps["reports.messages"]) out.push("messages");
  if (v.caps["invoices.analytics"] && v.branches) out.push("branches");
  return out;
}

/** A report's address, carrying the period when one is chosen. */
export function reportHref(slug: string, tab: ReportTab, p?: string | null): string {
  const path = tab === "overview" ? `/c/${slug}/reports` : `/c/${slug}/reports/${tab}`;
  return p && p !== "month" ? `${path}?p=${encodeURIComponent(p)}` : path;
}

/** Which tab a path is on. */
export function reportTabOf(pathname: string): ReportTab {
  const seg = pathname.split("/reports")[1]?.split("/")[1] ?? "";
  return (["mine", "appointments", "patients", "treatments", "money", "team", "messages", "branches"] as const).find(
    (t) => t === seg
  ) ?? "overview";
}
