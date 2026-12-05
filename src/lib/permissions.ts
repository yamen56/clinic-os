/**
 * What a member of staff may do.
 *
 * One list, in one file, so that a capability cannot exist on a screen and be
 * missing from the settings page that is supposed to control it. Every gate in
 * the app reads `caps` — no screen re-derives permission from a job title.
 *
 * Two levels:
 *
 *   full   — everything, including capabilities that do not exist yet. This is
 *            deliberate. An owner who granted full access should not have to
 *            revisit every member each time a feature ships.
 *   custom — only what is ticked.
 *
 * The clinic owner is always full, whatever is stored, and the settings screen
 * refuses to change that. A clinic that can lock itself out of its own account
 * is a support ticket, not a feature.
 */

export const CAPABILITIES = [
  "dashboard",
  "conversations",
  "calendar",
  "patients",
  "patients.import",
  "patients.export",
  /*
    Who may change the note categories themselves — add one, or delete one.

    Carved out of `patients`, which is where it used to live: anyone who could
    open a patient file could invent a category, and deleting one was not
    possible at all. Both are edits to a vocabulary the whole clinic files
    against, not to one patient's record, so they belong to whoever decides how
    the clinic keeps its notes rather than to everyone who writes them.

    Silence in a stored map means no, the same reading `invoices.analytics` was
    changed to: a member granted Patients — to write notes, which is the job —
    should not also quietly be able to delete the category forty notes sit
    under. An owner ticks this for the person who curates the list.
  */
  "patients.categories",
  /*
    Write a prescription and send it to the patient on WhatsApp.

    Carved out of `patients` because it is two things opening a file is not: a
    clinical act done in a doctor's name, and a message that leaves the building
    with that doctor's signature on it. Reading the prescriptions already in a
    file stays with `patients` — they are part of the record, like its files.

    Dotted, so `REQUIRES` ties it to `patients`, and deliberately not gated on a
    job title: an assistant typing for the doctor is the ordinary case in a busy
    clinic, and the owner decides who that is by ticking it.
  */
  "patients.prescriptions",
  /*
    Record on the dental chart: what was found on a tooth, what is planned,
    what was done. A clinical record in a doctor's name, so carved out of
    `patients` the way prescriptions are — reading the chart stays with
    `patients`, like the rest of the file — and dotted, so an assistant who
    charts for the dentist is ticked by the owner rather than assumed.
  */
  "patients.charts",
  /*
    Fold a duplicate file into another. Irreversible from the screen — the
    duplicate's notes, files, invoices and appointments move and it is gone from
    every list — so it is housekeeping an owner hands to somebody, not a side
    effect of being able to open a file.
  */
  "patients.merge",
  "documents",
  "documents.manage",
  "documents.void",
  "invoices",
  "invoices.analytics",
  /*
    Void an invoice. The same argument as `documents.void`: raising and
    settling invoices is the desk's job, cancelling one is not the same act — a
    voided invoice that was filed raises a credit note with the tax authority.
  */
  "invoices.void",
  /*
    The whole list of invoices and payments, not only today's.

    Yamen, 2026-11-20: staff who take the money should be able to "only see
    today's and create new ones". Off, the Invoices and Payments lists show what
    was raised or taken today and nothing older, and an invoice from another
    day opens only while it still has something to pay — the desk still has to
    settle a patient's balance, which is the job. Raising, taking a payment and
    the patient file's balance are `invoices`, untouched.

    Inherited from `invoices` (see INHERITED below), so nobody loses the list on
    deploy: an owner unticks it for the person who should see only today.
  */
  "invoices.history",
  /*
    Insurance, as one switch.

    It used to be spread across three others — claims rode on `invoices`, the
    list of companies on `settings`, the card on a patient's file on `patients` —
    so there was no way to say "this person does not deal with insurers" short
    of taking away the invoices, the settings or the patients they also needed.
    Off, a member sees no claims tab, no insurance card or insurer chip on a
    file, no claim panel on an invoice, and cannot set any of it through the
    API either.

    Not off: the arithmetic. An invoice raised for an insured patient still
    takes the insurer's share off what the patient pays, whoever raises it — the
    split is a fact about the patient, and a receptionist without this switch
    still has to collect the right amount.
  */
  "insurance",
  /* Work the claims: submitted, approved, rejected, paid, and the statement. */
  "insurance.claims",
  /*
    The companies and their terms. A tab of Settings, so it needs Settings too —
    see the second entry in `REQUIRES`.
  */
  "insurance.companies",
  /*
    A doctor's own earnings, and nobody else's.

    Top-level rather than `invoices.earnings`, which would have been the tidier
    name and does not work: a dotted capability needs a `REQUIRES` parent, the
    parent would be `invoices`, and a doctor does not have `invoices` — by
    design, and the resolver would strip this from the only role meant to hold
    it. The all-doctors payout report is a different screen gated on
    `invoices.analytics`; this one is strictly "mine".
  */
  "earnings",
  /*
    What the clinic spends, and what it therefore actually kept.

    Top-level for the same reason `earnings` is, and for one of its own: the
    person who does the buying is not necessarily the person who does the
    billing, so this has to be grantable without also handing over Invoices. It
    is emphatically not `invoices.expenses` — that would require `invoices`, and
    a receptionist granted the takings would silently also get the salary bill,
    which is the most sensitive number in the business.
  */
  "expenses",
  /*
    The face chart's products and stock (0085): the companies the clinic buys
    from, the products, what comes in and what goes out. Top-level, like
    `expenses`: receiving stock records what it cost, and Yamen wanted the
    doctor able to add companies and products without being handed the
    clinic's invoices. A module's capability — masked unless the clinic has the
    face chart (features.ts).
  */
  "stock",
  /*
    Reports (2026-12-03): the clinic's figures, read rather than worked.

    The section on its own opens one thing — a doctor's own work ("My work"):
    their visits, their patients, their treatments, never a colleague's and
    never the clinic's money. Every doctor starts with it (ROLE_DEFAULTS, and
    the inheritance rule below for maps written before it existed), because it
    shows nothing a doctor's own diary and files do not already show them.

    The clinic-wide areas are ticked one by one under it, deliberately: the
    section switch ticks none of them (`manual` in CAPABILITY_GROUPS). Money is
    the old `invoices.analytics`, which moved here from under Invoices — so a
    partner doctor can be shown the clinic's takings without being handed the
    invoice list, and the person who sees no-shows need not see the money.
  */
  "reports",
  "reports.appointments",
  "reports.treatments",
  "reports.team",
  "reports.messages",
  /*
    HR (2026-12-05), the module's two doors.

    `hr` is a person's own side of it: their rota, and later their clock,
    their leave and their payslips. Everybody on the staff has it — it shows
    nobody anything about a colleague — so silence in a stored map inherits it
    (INHERITED below) and every job's defaults include it. The module decides
    whether it shows at all (features.ts).

    `hr.team` runs everybody's: the team rota, the usual week of every member,
    and later the attendance board and the approvals. Inherited from
    `settings.staff`, which already decides who manages the staff, and ticked
    by hand for anybody else — a head nurse who runs the rota without being
    handed the staff screen.
  */
  "hr",
  "hr.team",
  "campaigns",
  "automations",
  "ai",
  "settings",
  "settings.clinic",
  "settings.staff",
  /*
    Settings, tab by tab. Until these existed, `settings` opened every tab but
    the two above — which meant the person trusted to fix a service's price
    could also unlink the clinic's WhatsApp number.
  */
  "settings.services",
  "settings.booking",
  "settings.whatsapp",
  "settings.tags",
  /*
    `settings.support_visits` was here until 2026-12-05: its own tab listing
    the Clinicti team's visits. The Activity log shows the same visits under
    its Support filter, with what was done during each, so the tab and its
    switch went (Yamen: "no need for the support visit tab"). A stored map
    that still names it is harmless: unknown keys are ignored.

    HIPAA mode and its sign-in rules (Settings → Security, 2026-12-04), and the
    clinic's own activity log. Full control only: no job's defaults and no
    inheritance, because both decide or reveal who saw which patient.
  */
  "settings.security",
  "settings.audit",
] as const;

export type Capability = (typeof CAPABILITIES)[number];

export type CapabilityMap = Record<Capability, boolean>;

/** Job title. Decides scheduling, not access — only a doctor is bookable. */
export type MemberRole = "doctor" | "receptionist" | "other";

export type AccessSetting = {
  level: "full" | "custom";
  caps: Partial<Record<Capability, boolean>>;
};

/**
 * Capabilities that only make sense alongside another one. Hiding a section but
 * leaving its actions ticked would produce a member who may void a document they
 * cannot open, so the resolver closes that off rather than trusting the stored
 * map — the same rule then applies to a hand-edited row, not just to the UI.
 *
 * A list, because one capability needs two: the insurance companies are a tab
 * of Settings and part of Insurance, and switching off either takes them away.
 */
const REQUIRES: Partial<Record<Capability, Capability[]>> = {
  "patients.import": ["patients"],
  "patients.export": ["patients"],
  "patients.categories": ["patients"],
  "patients.prescriptions": ["patients"],
  "patients.charts": ["patients"],
  "patients.merge": ["patients"],
  "documents.manage": ["documents"],
  "documents.void": ["documents"],
  /*
    Money is a report (2026-12-03), so it hangs off Reports rather than
    Invoices: a partner doctor may read the clinic's takings without raising
    or seeing anybody's invoices.
  */
  "invoices.analytics": ["reports"],
  "reports.appointments": ["reports"],
  "reports.treatments": ["reports"],
  "reports.team": ["reports"],
  "reports.messages": ["reports"],
  "hr.team": ["hr"],
  "invoices.void": ["invoices"],
  "invoices.history": ["invoices"],
  "insurance.claims": ["insurance"],
  "insurance.companies": ["insurance", "settings"],
  "settings.clinic": ["settings"],
  "settings.staff": ["settings"],
  "settings.services": ["settings"],
  "settings.booking": ["settings"],
  "settings.whatsapp": ["settings"],
  "settings.tags": ["settings"],
  "settings.security": ["settings"],
  "settings.audit": ["settings"],
};

/** Every capability's prerequisites are held. */
function requirementsMet(caps: Partial<Record<Capability, boolean>>, cap: Capability): boolean {
  return (REQUIRES[cap] ?? []).every((needed) => caps[needed] === true);
}

/** Switch off anything whose prerequisites are not all held. */
function enforceRequires<T extends Partial<Record<Capability, boolean>>>(caps: T): T {
  for (const cap of Object.keys(REQUIRES) as Capability[]) {
    if (!requirementsMet(caps, cap)) (caps as Partial<Record<Capability, boolean>>)[cap] = false;
  }
  return caps;
}

/**
 * The same rule for a map built somewhere else — the licence mask in
 * lib/features, which denies a module's parents and must take their children
 * with them. Returns a copy.
 */
export function closeRequirements(caps: CapabilityMap): CapabilityMap {
  return enforceRequires({ ...caps });
}

/**
 * Starting points for the access editor: what a person in each line of work
 * needs on day one, and nothing they do not (2026-12-05).
 *
 * The rule they were cut by: **the desk runs the day, the owner sets the
 * terms.** Booking, the inbox, files, taking money and working claims are the
 * day. Prices, what each insurer covers, the clinic's WhatsApp number, the
 * public booking page, cancelling money already taken and anything written in
 * a doctor's name are terms, so no starting point but the manager's holds them,
 * and an owner ticks them for the one person who should.
 *
 * Only a starting point. Nothing reads these after the editor has been saved:
 * a member's own ticks are what count. Three of them are the jobs (doctor,
 * receptionist, other, which also decide who is bookable); the other three are
 * people the job list files under "Something else", who used to start with the
 * same three switches whatever they actually did.
 */
export type AccessPreset = "doctor" | "receptionist" | "assistant" | "accountant" | "manager" | "other";

export const ACCESS_PRESETS: Record<AccessPreset, Capability[]> = {
  /*
    A doctor on a revenue share can see what they have earned, and nothing else
    about the clinic's money. Reports on its own is "My work": the doctor's own
    figures, nothing wider. Documents with sending, because taking a patient's
    consent before a procedure is the treating doctor's act, not the desk's.
  */
  doctor: [
    "dashboard",
    "calendar",
    "patients",
    "patients.prescriptions",
    "patients.charts",
    "documents",
    "documents.manage",
    "earnings",
    "stock",
    "reports",
    "hr",
  ],
  receptionist: [
    "dashboard",
    "conversations",
    "calendar",
    "patients",
    // Bringing a list in is desk work. Taking the whole list out is not.
    "patients.import",
    "patients.merge",
    "documents",
    "documents.manage",
    // The desk takes the deliveries in.
    "stock",
    "invoices",
    // Every invoice, not only today's: off for whoever should see only their day.
    "invoices.history",
    "insurance",
    "insurance.claims",
    /*
      Not here, and each one deliberately:

      - `patients.prescriptions`: it goes out under a doctor's signature. The
        assistant who types what the doctor dictates starts from Assistant.
      - `invoices.void`: cancelling money already taken is how a drawer comes up
        short without anybody noticing. The Activity log records it; the owner
        decides who may do it.
      - `invoices.analytics`: the clinic's takings are the owner's number
        (DECISIONS #73). The desk still sees what it collected today.
      - `insurance.companies`, `settings.services`: what an insurer covers and
        what a service costs are prices.
      - `settings.whatsapp`, `settings.booking`: unlinking the clinic's number
        stops every reminder, and the booking page is what the public sees.
    */
    "settings",
    "settings.tags",
    "hr",
  ],
  /*
    The assistant or nurse at the chair: records the visit and the chart, types
    the prescription the doctor dictates, hands the consent form over, takes
    the stock in. No money and no inbox.
  */
  assistant: [
    "dashboard",
    "calendar",
    "patients",
    "patients.charts",
    "patients.prescriptions",
    "documents",
    "documents.manage",
    "stock",
    "hr",
  ],
  /*
    The accountant: the money and nothing clinical. No patient files and no
    diary; an invoice already names the patient it is for. Lands on Invoices.
  */
  accountant: [
    "invoices",
    "invoices.history",
    "insurance",
    "insurance.claims",
    "expenses",
    "reports",
    "invoices.analytics",
    "hr",
  ],
  /*
    The practice manager runs the clinic without being its doctor or its owner:
    everything but what is written in a doctor's name, taking the whole patient
    list out, and the two switches that decide or reveal who saw which patient
    (Security, Activity log). The staff screen is theirs, and since 2026-12-05
    it lets them give only what they hold themselves (`fitGrant`).
  */
  manager: [
    "dashboard",
    "conversations",
    "calendar",
    "patients",
    "patients.import",
    "patients.merge",
    "patients.categories",
    "documents",
    "documents.manage",
    "documents.void",
    "stock",
    "invoices",
    "invoices.history",
    "invoices.void",
    "insurance",
    "insurance.claims",
    "insurance.companies",
    "expenses",
    "reports",
    "reports.appointments",
    "reports.treatments",
    "invoices.analytics",
    "reports.team",
    "reports.messages",
    "campaigns",
    "automations",
    "ai",
    "settings",
    "settings.clinic",
    "settings.services",
    "settings.booking",
    "settings.whatsapp",
    "settings.tags",
    "settings.staff",
    "hr",
    "hr.team",
  ],
  other: ["dashboard", "calendar", "patients", "hr"],
};

/** What picking a job on the invite form ticks. */
export const ROLE_DEFAULTS: Record<MemberRole, Capability[]> = {
  doctor: ACCESS_PRESETS.doctor,
  receptionist: ACCESS_PRESETS.receptionist,
  other: ACCESS_PRESETS.other,
};

/*
  What a row with no access level at all means: one written before the access
  model existed (0014), or one whose access was never set.

  Frozen at the defaults those rows were written under, and deliberately not
  ROLE_DEFAULTS. The defaults above are a suggestion for somebody being added
  today; this is a promise about what people already have. Reading the new
  suggestion into an old row would take the prescription pad off a legacy
  receptionist on deploy, which is a change of access nobody asked for.
*/
const LEGACY_ROLE_DEFAULTS: Record<MemberRole, Capability[]> = {
  doctor: ["dashboard", "calendar", "patients", "patients.prescriptions", "patients.charts", "documents", "earnings", "stock", "reports"],
  receptionist: [
    "dashboard",
    "conversations",
    "calendar",
    "patients",
    "patients.import",
    "patients.prescriptions",
    "patients.merge",
    "documents",
    "documents.manage",
    "stock",
    "invoices",
    "invoices.history",
    "invoices.void",
    "insurance",
    "insurance.claims",
    "insurance.companies",
    "settings",
    "settings.services",
    "settings.booking",
    "settings.whatsapp",
    "settings.tags",
  ],
  other: ["dashboard", "calendar", "patients"],
};

function empty(): CapabilityMap {
  return Object.fromEntries(CAPABILITIES.map((c) => [c, false])) as CapabilityMap;
}

export function allCapabilities(): CapabilityMap {
  return Object.fromEntries(CAPABILITIES.map((c) => [c, true])) as CapabilityMap;
}

export function capabilitiesFor(list: Capability[]): CapabilityMap {
  const m = empty();
  for (const c of list) m[c] = true;
  return m;
}

/**
 * Reads whatever is in `clinic_members.permissions` and returns a complete map.
 *
 * It has to tolerate three shapes: the current one, the pre-0014 `{}` and
 * `{automations:true}`, and anything hand-edited since. Unknown keys are
 * ignored and missing ones are false, so a malformed row denies rather than
 * grants.
 */
export function resolveCapabilities(
  raw: Record<string, unknown> | null | undefined,
  opts: { isOwner: boolean; role: MemberRole }
): CapabilityMap {
  if (opts.isOwner) return allCapabilities();

  const stored = (raw ?? {}) as Partial<AccessSetting> & Record<string, unknown>;
  if (stored.level === "full") return allCapabilities();

  let caps: CapabilityMap;
  /*
    What the stored map has an opinion about. Empty for a row written before this
    model existed, which is the point: the inheritance rules below have to read
    that silence the same way whichever shape the row is in.
  */
  let ticked: Record<string, unknown> = {};
  if (stored.level === "custom" && stored.caps && typeof stored.caps === "object") {
    ticked = stored.caps as Record<string, unknown>;
    caps = empty();
    for (const c of CAPABILITIES) if (ticked[c] === true) caps[c] = true;
    /*
      `ai` was split out of `automations` after these rows were written, so a
      map saved before the split has no opinion about it — only a `true` under
      `automations`, which at the time meant both screens. Reading that silence
      as a denial would have taken the AI agent away from every member who had
      it, in every clinic, on deploy. An explicit false is still honoured; only
      the absence inherits.
    */
    if (!("ai" in ticked) && caps.automations) caps.ai = true;
    /*
      `invoices.analytics` used to inherit from `invoices` here, on the same
      reasoning as the `ai` rule above: the split came after these rows were
      written, so silence meant "they had it before".

      **Removed deliberately, and it is the one rule that has been reversed.**
      The inheritance was doing exactly what it was built to do and the effect
      was still wrong: a receptionist granted Invoices — to raise and settle
      them, which is the job — silently also received the clinic's takings.
      Nobody ticked it and so nobody thought to untick it, and a clinic found
      its staff looking at the week's revenue.

      An owner who wants somebody to see the takings ticks the box. Silence now
      means no, which is the answer that cannot surprise anyone.
    */
    /*
      `earnings` has no rule here, deliberately, and the absence is the decision.

      The three rules above all replace a capability that a *wider* grant used to
      imply, so silence inherits from that wider grant. `earnings` replaces
      nothing — before it there was no way for a doctor to see what they had
      earned, because there was nothing to earn. So a stored map that does not
      mention it is not ambiguous the way those were; it was written when the
      answer was no, and it stays no.

      That follows `patients.export` rather than `dashboard`, for the reason
      stated there: a capability that did not exist yesterday must never resolve
      to more access than the rule it replaced. A doctor on `full` picks it up
      automatically; one on a hand-ticked map needs an owner to tick it, which is
      the direction that cannot surprise anybody.
    */
  } else {
    /*
      No level recorded: a row written before this model existed, or one whose
      access has never been set. Fall back to what the job title implies, plus
      the one flag the old shape carried, so an un-migrated row still behaves.
    */
    caps = capabilitiesFor(LEGACY_ROLE_DEFAULTS[opts.role] ?? []);
    if (stored.automations === true) {
      caps.automations = true;
      caps.ai = true;
      caps.campaigns = true;
    }
  }

  /*
    Import inherits from `patients`, because it was open to anyone with the
    section until it became a capability of its own — reading the silence as a
    denial would take it away from people who have it today.

    Outside the branch above, unlike the two rules in it, because a row with no
    `level` at all is the *older* shape and so the one most certain to predate
    the split. Inside the branch, a legacy doctor — whose job defaults grant
    Patients — would have quietly lost the importer.

    Export does **not** inherit, and the asymmetry is the whole point. It was
    restricted to the clinic owner, so treating silence as a grant would hand
    every member with Patients the ability to walk out with the entire database.
    A capability that did not exist yesterday must never resolve to more access
    than the rule it replaced.
  */
  if (!("patients.import" in ticked) && caps.patients) caps["patients.import"] = true;

  /*
    A doctor's silence about prescriptions inherits from `patients`; nobody
    else's does.

    The capability is new, so every custom map written before it says nothing
    about it. Reading that as "no" — the `earnings` rule — would switch the
    feature off for every doctor on custom access the day it ships, and a doctor
    is the one person the feature is for. It grants no wider view either: a
    doctor with Patients already reads everything a prescription is written
    from. Other jobs do not inherit, because a prescription goes out under a
    doctor's signature, and who else may do that is the owner's decision to
    tick rather than ours to assume. An explicit false is honoured.
  */
  if (!("patients.prescriptions" in ticked) && opts.role === "doctor" && caps.patients) {
    caps["patients.prescriptions"] = true;
  }
  // The dental chart, on the same reasoning: new, the doctor is who it is for,
  // and it opens nothing a doctor with Patients cannot already read.
  if (!("patients.charts" in ticked) && opts.role === "doctor" && caps.patients) {
    caps["patients.charts"] = true;
  }
  // The face chart's products and stock, likewise: the doctor adds the companies and products (2026-10-28).
  if (!("stock" in ticked) && opts.role === "doctor" && caps.patients) {
    caps.stock = true;
  }

  /*
    The capabilities carved out on 2026-10-06, each from whatever used to grant
    it — the `patients.import` rule, applied to all of them at once.

    Every one of these was already possible for whoever held the wider switch,
    so a row written before the split that does not mention one is not a "no";
    it was written when the answer came with something else. Reading it as a
    denial would have taken WhatsApp, the services list and the claims away from
    every desk on deploy. An explicit false is honoured, and once a member is
    saved from the new screen every key is written, so the inheritance stops.

    Insurance comes from either door that used to open part of it: the claims
    from Invoices and the companies from Settings. Not from Patients, which
    showed the card on a file — so a doctor whose row predates this stops seeing
    a patient's insurer, which is billing, until an owner says otherwise.
  */
  const INHERITED: [Capability, boolean][] = [
    ["patients.merge", caps.patients],
    ["invoices.void", caps.invoices],
    ["invoices.history", caps.invoices],
    ["insurance", caps.invoices || caps.settings],
    ["insurance.claims", caps.invoices],
    ["insurance.companies", caps.settings],
    ["settings.services", caps.settings],
    ["settings.booking", caps.settings],
    ["settings.whatsapp", caps.settings],
    ["settings.tags", caps.settings],
    /*
      Reports (2026-12-03) from either of the two things it replaced or adds:
      whoever could open Finance → Analytics yesterday keeps the takings, which
      now live under Reports and need it; and a doctor gets "My work", which
      shows them only their own visits, patients and treatments — nothing a
      doctor with a diary cannot already read. The clinic-wide areas inherit
      from nothing: they did not exist, so silence is no.
    */
    ["reports", caps["invoices.analytics"] || opts.role === "doctor"],
    /*
      HR (2026-12-05). A person's own rota is theirs whatever else they hold —
      it shows them nothing about anybody else — so silence grants it. Running
      the team's follows whoever already manages the staff. The module still
      decides whether either shows (maskByFeatures).
    */
    ["hr", true],
    ["hr.team", caps["settings.staff"]],
  ];
  for (const [cap, from] of INHERITED) {
    if (!(cap in ticked) && from) caps[cap] = true;
  }

  /*
    The dashboard inherits from nothing, and that is the difference between this
    rule and the three above it.

    Those replaced a capability that used to be implied by a *wider* one, so the
    silence inherits from that wider grant. The dashboard was implied by nothing
    at all — it was simply the screen every member of every clinic could open,
    and the guards deliberately sent people there when they hit something they
    could not. So a stored map that does not mention it is not ambiguous: it was
    written when the answer was unconditionally yes.

    An explicit false is honoured, which is the whole point of the feature. Only
    the absence grants.
  */
  if (!("dashboard" in ticked)) caps.dashboard = true;

  return enforceRequires(caps);
}

/**
 * Serialises the settings-screen state back into the column.
 *
 * Every capability is written, including the false ones. That is what lets the
 * resolver tell "this owner said no" apart from "this row predates the setting"
 * — the inheritance rules there read an absent key as a grant, so a row that
 * listed only the ticked boxes would quietly re-grant what an owner unticked.
 *
 * `REQUIRES` is applied here as well as on the way out. The resolver is the
 * enforcement — every read goes through it — but a row is also read by people,
 * in the audit trail and in support, and one that claims a member may void a
 * document they cannot open is a row that will eventually be believed.
 */
export function toAccessSetting(level: "full" | "custom", caps: CapabilityMap): AccessSetting {
  if (level === "full") return { level: "full", caps: {} };
  const out: Partial<Record<Capability, boolean>> = {};
  for (const c of CAPABILITIES) out[c] = caps[c] === true;
  return { level: "custom", caps: enforceRequires(out) };
}

/**
 * The level to show on the settings screen.
 *
 * Only an explicit `full` counts as full. A row with no level — one written
 * before this model existed — resolves to its job's defaults, not to everything,
 * so reading it as "full" here would show the owner a screen claiming more
 * access than the member has and grant it for real on the next save.
 */
export function accessLevelOf(raw: Record<string, unknown> | null | undefined): "full" | "custom" {
  return (raw as { level?: string } | null)?.level === "full" ? "full" : "custom";
}

/**
 * The order the workspace falls back through when the dashboard is not an
 * option.

 * Until the dashboard became a capability, "where do I send someone who cannot
 * open this page" had one answer, and every guard in the app hard-coded it. Now
 * it has to be computed, and the order below is simply the nav's own order, so
 * a member who loses the front page lands on the screen that would have been
 * their next tab rather than somewhere arbitrary.
 *
 * `waitlist` is absent on purpose even though `calendar` grants it: it is a
 * worklist inside the calendar, not a place to start the day.
 */
const LANDING_ORDER: [(caps: CapabilityMap) => boolean, string][] = [
  [(c) => c.patients, "patients"],
  [(c) => c.calendar, "calendar"],
  [(c) => c.conversations, "conversations"],
  [(c) => c.documents, "documents"],
  [(c) => c.invoices, "invoices"],
  [(c) => c.expenses, "expenses"],
  /*
    Reports only when a clinic-wide area is held. `reports` alone is a doctor's
    own work, which needs a member id as well as the switch — a page that has
    nothing for this member would send them back here, and round it would go.
  */
  [(c) => REPORT_AREA_CAPS.some((k) => c[k]), "reports"],
  [(c) => c.campaigns, "campaigns"],
  [(c) => c.automations, "automations"],
  [(c) => c.ai, "ai"],
  [(c) => c.settings, "settings"],
];

/**
 * The clinic-wide report areas, each one a tick under Reports. Money is the
 * old `invoices.analytics`, kept under its name because the dashboard, the
 * payments download and the day-end alert all read it.
 */
export const REPORT_AREA_CAPS = [
  "reports.appointments",
  "reports.treatments",
  "invoices.analytics",
  "reports.team",
  "reports.messages",
] as const satisfies readonly Capability[];

/**
 * The first section this access can actually open, as a path under the clinic.
 *
 * Falls back to `profile`, which is nobody's idea of a home page and is the
 * right answer anyway: it is the only screen inside a workspace with no
 * capability in front of it, so it is the one place a redirect can always
 * terminate. A member who lands there has been given no sections at all, which
 * is a misconfiguration to see rather than a loop to sit in.
 */
export function landingPathIn(slug: string, caps: CapabilityMap): string {
  if (caps.dashboard) return `/c/${slug}`;
  for (const [held, path] of LANDING_ORDER) if (held(caps)) return `/c/${slug}/${path}`;
  return `/c/${slug}/profile`;
}

/**
 * Grouping for the settings screen, so actions sit under the section they belong
 * to — and, where several sections are one place in the nav, under a heading
 * that says so.
 *
 * Invoices, Earnings and Expenses stay three separate permissions even though
 * they are now three tabs of one screen. Merging them would undo the reason
 * both of the newer two are top-level: the person who does the buying is not
 * the person who does the billing, and a doctor who may see what they earned
 * has no business in either. `area` is a heading, not a gate.
 *
 * Every dotted capability is listed under exactly one section — the place an
 * owner would look for it. `insurance.companies` sits under Insurance although
 * it is a Settings tab, because "everything to do with insurers" is the
 * question somebody opening that section is asking; `REQUIRES` still ties it to
 * Settings as well.
 */
export type CapabilityArea = "daily" | "money" | "growth" | "admin";

export const CAPABILITY_GROUPS: {
  section: Capability;
  actions: Capability[];
  area: CapabilityArea;
  /**
   * Switching the section on ticks none of its actions. For Reports, whose
   * actions are what the clinic earns and how each doctor performs: a group
   * switch that quietly handed those out is the trap `invoices.analytics`
   * already fell into once (DECISIONS #73).
   */
  manual?: true;
}[] = [
  { section: "dashboard", actions: [], area: "daily" },
  { section: "calendar", actions: [], area: "daily" },
  { section: "conversations", actions: [], area: "daily" },
  {
    section: "patients",
    actions: [
      "patients.prescriptions",
      "patients.charts",
      "patients.import",
      "patients.export",
      "patients.merge",
      "patients.categories",
    ],
    area: "daily",
  },
  { section: "documents", actions: ["documents.manage", "documents.void"], area: "daily" },
  { section: "stock", actions: [], area: "daily" },
  { section: "invoices", actions: ["invoices.history", "invoices.void"], area: "money" },
  { section: "insurance", actions: ["insurance.claims", "insurance.companies"], area: "money" },
  { section: "earnings", actions: [], area: "money" },
  { section: "expenses", actions: [], area: "money" },
  { section: "campaigns", actions: [], area: "growth" },
  { section: "automations", actions: [], area: "growth" },
  { section: "ai", actions: [], area: "growth" },
  /*
    HR: a person's own side, and running the team's ticked by hand under it —
    `manual`, so giving somebody their own rota never also hands them everybody's.
  */
  { section: "hr", actions: ["hr.team"], area: "admin", manual: true },
  {
    section: "reports",
    actions: ["reports.appointments", "reports.treatments", "invoices.analytics", "reports.team", "reports.messages"],
    area: "admin",
    manual: true,
  },
  {
    section: "settings",
    actions: [
      "settings.clinic",
      "settings.services",
      "settings.booking",
      "settings.whatsapp",
      "settings.tags",
      "settings.security",
      "settings.audit",
      "settings.staff",
    ],
    area: "admin",
  },
];

/**
 * A section switched on or off, with everything under it.
 *
 * On grants every action listed under the section whose other prerequisites
 * are already held — the owner sees them ticked straight away and unticks what
 * this person should not have, which is the editor working the way people
 * expect a group switch to. Off takes every capability that needs it, wherever
 * that capability is listed, so Settings off also clears the insurance
 * companies shown under Insurance.
 */
export function withSection(caps: CapabilityMap, section: Capability, on: boolean): CapabilityMap {
  const next = { ...caps, [section]: on };
  if (on) {
    const group = CAPABILITY_GROUPS.find((g) => g.section === section);
    if (!group?.manual) for (const a of group?.actions ?? []) if (requirementsMet(next, a)) next[a] = true;
  }
  return enforceRequires(next);
}

/** The prerequisites of a capability that are not held, for saying why a switch is unavailable. */
export function missingRequirements(caps: CapabilityMap, cap: Capability): Capability[] {
  return (REQUIRES[cap] ?? []).filter((needed) => !caps[needed]);
}

/**
 * Who may give what (2026-12-05).
 *
 * `settings.staff` can be handed to somebody who is not the owner, and until
 * this existed that person could give anybody anything: full access to a
 * colleague, or to a second account of their own invited by email, and with it
 * Security, the Activity log and the whole patient list, none of which they
 * held themselves. Two colleagues with the staff screen could also simply
 * promote each other.
 *
 * Now, for anybody who is not the owner or on full access:
 *
 *   - they give only what they hold themselves, and never "full";
 *   - they do not change, switch off or remove somebody who holds more than
 *     they do. Saving that person's access from a smaller set would strip them,
 *     which is the same reach used the other way.
 *
 * `licensed` is the clinic's modules as a capability map,
 * `maskByFeatures(allCapabilities(), features)`. A capability whose module the
 * clinic does not have grants nothing today, so it is neither held nor given:
 * `fitGrant` carries such keys through from what the member had before.
 */
export type Granter = { isOwner: boolean; full: boolean; caps: CapabilityMap };

/** Whether the granter holds everything this access holds, counting only what the clinic's modules make real. */
export function withinReach(
  granter: Granter,
  held: { full: boolean; caps: CapabilityMap },
  licensed: CapabilityMap
): boolean {
  if (granter.isOwner || granter.full) return true;
  if (held.full) return false;
  return CAPABILITIES.every((c) => !licensed[c] || !held.caps[c] || granter.caps[c] === true);
}

/**
 * The access to store when this granter saves `wanted` for somebody who had
 * `before` (null for somebody new), or null when it reaches past the granter.
 */
export function fitGrant(
  granter: Granter,
  wanted: { level: "full" | "custom"; caps: CapabilityMap },
  before: CapabilityMap | null,
  licensed: CapabilityMap
): { level: "full" | "custom"; caps: CapabilityMap } | null {
  if (granter.isOwner || granter.full) return wanted;
  const caps = { ...wanted.caps };
  for (const c of CAPABILITIES) if (!licensed[c]) caps[c] = before?.[c] === true;
  return withinReach(granter, { full: wanted.level === "full", caps }, licensed)
    ? { level: wanted.level, caps }
    : null;
}
