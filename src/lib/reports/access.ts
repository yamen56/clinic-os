import { redirect } from "next/navigation";
import { can, hasFullControl, type ClinicAccess, type Membership } from "../auth";
import { guardClinic } from "../guard";
import { canSeeOwes } from "../invoice-scope";
import { landingPathIn } from "../permissions";
import { reportHref, reportTabs, type ReportTab } from "./tabs";

/**
 * What one member may see in Reports, worked out once per request.
 *
 * The tabs come from lib/reports/tabs. The rest are the finer cuts inside a
 * report that answer to grants of their own, so a report never becomes a
 * side door to something the access editor kept back:
 *
 *   money         amounts — what a treatment is worth, what a doctor produced,
 *                 what patients from an ad paid — only with Money
 *   spend         what the clinic spent: Money and Expenses
 *   shares        the doctors' cut: whoever holds the clinic
 *   linkPatients  a name is a link to the file only for whoever may open files
 *   exportNames   a downloaded list names patients only with `patients.export`,
 *                 the guarded door to the patient list; it never has phones
 *
 * Everything clinic-wide is skipped, not hidden: a query that does not run
 * cannot leak.
 */
export type ReportAccess = {
  tabs: ReportTab[];
  money: boolean;
  spend: boolean;
  shares: boolean;
  linkPatients: boolean;
  linkCalendar: boolean;
  linkInvoices: boolean;
  /** `canSeeOwes`: the unpaid list is the clinic's, not one doctor's own. */
  owes: boolean;
  exportNames: boolean;
  /** This doctor's member id when "My work" is open to them; never anything from a request. */
  me: string | null;
  modules: {
    dental: boolean;
    aesthetic: boolean;
    documents: boolean;
    automations: boolean;
    campaigns: boolean;
    ai: boolean;
    insurance: boolean;
  };
};

/** The other branches of this clinic's group whose money this person may read there — itself included. */
export function branchesFor(access: ClinicAccess): Membership[] {
  const groupId = access.clinic.groupId;
  if (!groupId || !access.clinic.features.branches) return [];
  const rows = access.session.memberships.filter(
    (m) => m.groupId === groupId && !m.deletedAt && m.caps["invoices.analytics"]
  );
  return rows.length >= 2 ? rows : [];
}

export function reportAccess(access: ClinicAccess): ReportAccess {
  const tabs = reportTabs({
    caps: access.caps,
    role: access.role,
    memberId: access.memberId,
    branches: branchesFor(access).length >= 2,
  });
  const money = can(access, "invoices.analytics");
  const f = access.clinic.features;
  return {
    tabs,
    money,
    spend: money && can(access, "expenses"),
    shares: money && hasFullControl(access),
    linkPatients: can(access, "patients"),
    linkCalendar: can(access, "calendar"),
    linkInvoices: can(access, "invoices"),
    owes: canSeeOwes(access),
    exportNames: can(access, "patients.export"),
    me: tabs.includes("mine") ? access.memberId : null,
    modules: {
      dental: !!f.dental,
      aesthetic: !!f.aesthetic,
      documents: !!f.documents && can(access, "documents"),
      automations: !!f.automations,
      campaigns: !!f.campaigns,
      ai: !!f.ai,
      insurance: can(access, "insurance.claims"),
    },
  };
}

/**
 * The gate every report page calls first. A layout is not a gate — Next
 * renders it and the page at the same time — and a report's URL can be typed.
 *
 * Someone without this tab goes to the first one they have, and someone with
 * none to wherever their access starts; never back here, which would loop.
 */
export async function requireReportTab(slug: string, tab: ReportTab): Promise<{ access: ClinicAccess; ra: ReportAccess }> {
  const access = await guardClinic(slug);
  const ra = reportAccess(access);
  if (!ra.tabs.includes(tab)) {
    redirect(ra.tabs.length ? reportHref(slug, ra.tabs[0]) : landingPathIn(slug, access.caps));
  }
  return { access, ra };
}
