import { CAPABILITIES, closeRequirements, type Capability, type CapabilityMap } from "./permissions";

/**
 * What a clinic is licensed for.
 *
 * A second gate above `lib/permissions`, and the distinction between the two is
 * worth being exact about, because they look similar and answer different
 * questions:
 *
 *   capabilities — what this *member of staff* may reach inside their clinic.
 *                  The clinic's owner decides them, and an owner always has all
 *                  of them.
 *   features     — what this *clinic* bought. The agency decides them, and the
 *                  owner cannot grant themselves one.
 *
 * They meet in exactly one place: `resolveCapabilities` is masked by the
 * clinic's features when a session is built, so a module the clinic does not
 * have is false in `caps` for everybody including the owner. That is the whole
 * enforcement story — the nav renders from `caps`, `guardCap` reads `caps`, and
 * every server action reads `caps` through `can()`. Nothing had to be taught
 * about features individually, which is the point: a gate that has to be
 * remembered in eighty call sites is a gate with holes in it.
 */

export const FEATURES = [
  "conversations",
  "calendar",
  "patients",
  "documents",
  "invoices",
  "campaigns",
  "automations",
  "ai",
  "einvoicing",
  /*
    The dental chart on every patient file. A module the agency switches on for
    a clinic that charts teeth — a dental clinic, or a medical centre with a
    dental department — rather than something every clinic sees.
  */
  "dental",
  /*
    The face chart, for an aesthetic clinic: the doctor taps the parts of the
    face treated, says what was done, and reception bills it. Opt-in like the
    dental chart — the agency turns it on, one clinic at a time.
  */
  "aesthetic",
  /*
    Stock (0085; every clinic since 0135, Yamen 2026-12-05): what is on the
    shelf, deliveries in, what each service uses and what to order. On for
    every clinic and in every plan; the agency can switch it off for one.
  */
  "stock",
  /*
    The treatment coordinator (2026-11-09, a test): the system books a
    patient's next session itself — packages, courses, the doctor's "come
    back in…" — invites where the next visit is not clear, and follows up
    enquiries. Opt-in and switched on for test clinics only while it is
    measured (see lib/courses.ts).
  */
  "coordinator",
  /*
    The plan modules (2026-11-27, lib/plans.ts). Each is something one plan
    sells and a cheaper one does not, carved out of a module every plan has.
  */
  /*
    Sending a signing link to a phone. `documents` itself — the forms, the
    print, the clinic's own tablet — is in every plan; this is the link that
    leaves the building.
  */
  "esign_remote",
  /* The public booking links, and the patient's own change-or-cancel link (/v). */
  "booking",
  /* The clinic's machines: the bridge, the devices station, the imaging inbox. */
  "devices",
  /*
    Building a flow: starting from scratch, adding and rewiring steps, the
    flow's own settings and test runs. Without it a clinic still runs the
    gallery's flows and edits their wording and timing.
  */
  "automations_advanced",
  /* More than one workspace under one owner (Phase 4 of the 11-27 plan). */
  "branches",
  /* The clinic's brand instead of Clinicti's on every page a patient sees. */
  "branding",
  /*
    HR (2026-12-05): the rota, and later attendance, leave and payroll. A
    module like the others, switched on per clinic from the admin picker and
    off everywhere until it is (OPT_IN_FEATURES) — Yamen: "it should be able
    to turn it on or off like other modules".
  */
  "hr",
] as const;

export type Feature = (typeof FEATURES)[number];
export type FeatureMap = Record<Feature, boolean>;

/**
 * Modules that are **off** until somebody asks for them.
 *
 * The rule everywhere else is that a missing key means on, because the column
 * arrived in a database full of clinics who had bought the whole product. That
 * rule is wrong for a module which files a clinic's invoices with a tax
 * authority under credentials only that clinic can supply: switching it on by
 * default would put a compliance obligation in front of six clinics who never
 * asked for one, and it cannot work for any of them anyway until they paste in
 * an ISTD client id.
 *
 * So these are opt-in twice over — the agency licenses it, and the clinic still
 * has to configure it before a single invoice moves.
 */
export const OPT_IN_FEATURES = new Set<Feature>([
  "einvoicing",
  // A tooth chart on a dermatology clinic's files is noise, so it waits to be
  // switched on — the dental clinics that already existed were, in 0068.
  "dental",
  // Yamen, 2026-10-28: "it now don't appear to all clinics unless I gave them
  // the permission". Nothing turns it on but the switch — no specialty, no
  // migration (0084 switched it on for nobody).
  "aesthetic",
  // A test: nobody gets it until the agency switches it on for that clinic.
  "coordinator",
  /*
    Both new in 2026-11-27 and sold only above the Doctor plan, and neither
    existed before — a clinic whose row says nothing about them was never sold
    them. (The other plan modules split something every clinic already had, so
    for them silence keeps meaning "on", like every older module.)
  */
  "branches",
  "branding",
  // New in 2026-12-05 and sold to nobody yet: a clinic whose row is silent never asked for it.
  "hr",
]);

/**
 * Modules still being tried on test clinics. The Admin picker's "All" leaves
 * them as they are — a clinic set up with everything on must not become a
 * test clinic by accident — and they are not counted in its "n of N".
 */
export const TEST_FEATURES = new Set<Feature>(["coordinator"]);

/**
 * The charts a doctor records on. `patients.charts` is the right to record
 * what was done to a patient: on whichever chart the clinic has, and on the
 * treatment record every clinic has (0108). So no module masks it any more —
 * a clinic with no chart still records its visits — and every clinic bills
 * from what was recorded: the desk's Ready to bill and the invoice builder's
 * "From the chart" are no longer a chart clinic's alone.
 */
export const CHART_FEATURES: Feature[] = ["dental", "aesthetic"];

/**
 * The capabilities each module owns.
 *
 * `settings` is deliberately absent: a clinic that cannot open its own settings
 * cannot set its working hours, its branding or its staff, and would have to
 * ring the agency to change a phone number. It is not a module anybody sells.
 */
const FEATURE_CAPS: Record<Feature, Capability[]> = {
  // The Messages report reads the WhatsApp inbox: no inbox, nothing to report.
  conversations: ["conversations", "reports.messages"],
  calendar: ["calendar"],
  // Prescriptions go out on WhatsApp under a doctor's name, so they are named
  // here rather than left to the patients gate: a masked module must not leave
  // a send behind it.
  patients: ["patients", "patients.prescriptions", "patients.charts"],
  documents: ["documents", "documents.manage", "documents.void"],
  /*
    `invoices.analytics` and `earnings` were both missing from this list at
    different times, and the effect is the same each way: `maskByFeatures` only
    denies what is named here, so a clinic whose invoicing was switched off kept
    the revenue tiles on its dashboard. Every capability the module owns goes in.
  */
  /*
    Insurance too: it is top-level, so the REQUIRES sweep in maskByFeatures
    does not catch it, and a clinic without invoicing kept a Claims tab.
  */
  invoices: ["invoices", "invoices.analytics", "earnings", "expenses", "insurance"],
  campaigns: ["campaigns"],
  automations: ["automations"],
  ai: ["ai"],
  // E-invoicing rides on the invoices module rather than owning a capability of
  // its own: it is not a screen somebody visits, it is what happens to an
  // invoice. Its own settings tab is gated on the feature directly.
  einvoicing: [],
  // Off, the chart's tab is gone from every file. Recording on it is
  // `patients.charts`, shared by the charts — see CHART_FEATURES.
  dental: [],
  // Recording on it is `patients.charts`, shared. Its products are Stock's, which every clinic has.
  aesthetic: [],
  stock: ["stock"],
  // Not a screen of its own: it acts through automations and the Treatments list.
  coordinator: [],
  // The rest gate their own screens and sends on the feature directly, because
  // each is part of a screen whose capability every plan keeps.
  esign_remote: [],
  booking: ["settings.booking"],
  devices: [],
  automations_advanced: [],
  branches: [],
  branding: [],
  // Off, the rota and everything after it are gone from every member, whatever their stored access says.
  hr: ["hr", "hr.team"],
};

/**
 * Reads `clinics.features` into a complete map.
 *
 * A missing key is **on**. The column was added to a database full of clinics
 * that had bought the whole product, and the alternative — treating `{}` as
 * nothing licensed — would have switched off every workspace on the platform at
 * the moment of the migration. It also means a feature added next year is on
 * for everybody until somebody decides otherwise, which is the right default
 * for a thing the customer is already paying for.
 */
export function resolveFeatures(raw: Record<string, unknown> | null | undefined): FeatureMap {
  const stored = raw ?? {};
  return Object.fromEntries(
    // Opt-in modules invert the rule: absent means off, and only an explicit
    // `true` turns one on. See OPT_IN_FEATURES.
    FEATURES.map((f) => [f, OPT_IN_FEATURES.has(f) ? stored[f] === true : stored[f] !== false])
  ) as FeatureMap;
}

/**
 * `resolveFeatures` as a SQL predicate, for the queries that have no session —
 * the public booking page, a patient's visit link, a signing link. Expects the
 * clinics row aliased `alias`. The worker has the same in worker/features.ts.
 */
export function featureSql(feature: Feature, alias = "cl"): string {
  return OPT_IN_FEATURES.has(feature)
    ? `coalesce((${alias}.features->>'${feature}')::boolean, false)`
    : `coalesce((${alias}.features->>'${feature}')::boolean, true)`;
}

/**
 * What the clinic's patient-changes setting (0115) means once its licence is
 * counted: "off" without the booking module, whatever the setting says. Read
 * in place of `cl.patient_changes` wherever a link is offered or honoured.
 */
export function patientChangesSql(alias = "cl"): string {
  return `(case when ${featureSql("booking", alias)} then ${alias}.patient_changes else 'off' end)`;
}

/** Serialises the admin editor's state back into the column. */
export function toFeatureSetting(map: FeatureMap): Record<Feature, boolean> {
  return Object.fromEntries(FEATURES.map((f) => [f, map[f] === true])) as Record<Feature, boolean>;
}

/**
 * Capabilities, minus anything the clinic is not licensed for.
 *
 * Applied after `resolveCapabilities`, never before: a member's stored
 * permissions are theirs and should survive a module being switched off and
 * back on. Masking at read time means restoring the feature restores exactly
 * the access people had, with nothing to re-tick.
 */
export function maskByFeatures(caps: CapabilityMap, features: FeatureMap): CapabilityMap {
  const denied = new Set<Capability>();
  for (const f of FEATURES) {
    if (!features[f]) for (const cap of FEATURE_CAPS[f]) denied.add(cap);
  }
  if (denied.size === 0) return caps;
  const out = { ...caps };
  for (const cap of CAPABILITIES) if (denied.has(cap)) out[cap] = false;
  /*
    And everything that needs what was just denied. Without this a module's
    dotted capabilities outlived it — `invoices.void` and `insurance.claims`
    with invoicing switched off — because FEATURE_CAPS names only the parents.
  */
  return closeRequirements(out);
}

