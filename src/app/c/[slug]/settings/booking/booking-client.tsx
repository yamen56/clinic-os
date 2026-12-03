"use client";

import { useId, useState, useSyncExternalStore, useTransition } from "react";
import { useI18n } from "@/lib/i18n/client";
import { Card, CardHeader } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { buttonClass } from "@/components/ui/button-class";
import { Field, Input, NumberInput, Select, Textarea, Toggle } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { EmptyState, Tabs } from "@/components/ui/misc";
import { Modal, ConfirmDialog } from "@/components/ui/modal";
import { HintToggle, useFoldedHints } from "@/components/ui/hints";
import { useToast } from "@/components/ui/toast";
import { WeeklyHoursEditor } from "@/components/weekly-hours-editor";
import { QUESTION_TYPES, type QuestionType } from "@/lib/booking-intake";
import { ServiceChips } from "@/components/ui/service-picker";
import { DAY_KEYS, type WeeklyHours } from "@/lib/hours";
import { describeDays, describeHours, isTimed, type OnlineTimes } from "@/lib/online-times";
import {
  saveBookingLinkAction,
  deleteBookingLinkAction,
  saveBookingQuestionAction,
  deleteBookingQuestionAction,
  moveBookingQuestionAction,
  savePatientChangesAction,
  saveServiceOnlineTimesAction,
} from "./actions";
import {
  Plus,
  Pencil,
  Trash2,
  Copy,
  ExternalLink,
  ChevronUp,
  ChevronDown,
  ClipboardList,
  Link2,
  ListPlus,
  CalendarClock,
  CalendarDays,
  Clock,
  Stethoscope,
  ListChecks,
  LayoutTemplate,
  Check,
} from "lucide-react";

type LinkRow = {
  id: string;
  name: string;
  slug: string;
  doctor_member_ids: string[];
  service_ids: string[];
  section_id: string | null;
  min_notice_min: number;
  max_days_ahead: number;
  slot_granularity_min: number;
  approval_mode: "instant" | "approval";
  active: boolean;
  headline: string | null;
  headline_ar: string | null;
  intro: string | null;
  intro_ar: string | null;
  success_note: string | null;
  success_note_ar: string | null;
  show_prices: boolean;
  allow_any_doctor: boolean;
  consent_text: string | null;
  consent_text_ar: string | null;
  require_consent: boolean;
  /** Hide "choose a service" when this link comes down to exactly one. */
  skip_service_step: boolean;
  /** Ask for a WhatsApp code before booking. On unless the clinic turns it off. */
  require_otp: boolean;
  /** A patient may book several services in one visit (0106). Off unless the clinic turns it on. */
  allow_multiple_services: boolean;
  /** The page opens on a band in the clinic's colour (0107). On unless the clinic turns it off. */
  brand_header: boolean;
};

type QuestionRow = {
  id: string;
  booking_link_id: string | null;
  label: string;
  label_ar: string | null;
  help: string | null;
  help_ar: string | null;
  field_type: QuestionType;
  options: string[];
  options_ar: string[];
  required: boolean;
  service_ids: string[];
  patient_field_key: string | null;
  active: boolean;
  display_order: number;
};

type PatientField = {
  key: string;
  label: string;
  label_ar: string | null;
  field_type: string;
  options: string[];
};

type ServiceRow = {
  id: string;
  name: string;
  name_ar: string | null;
  bookable_online: boolean;
  section_id: string | null;
  duration_min?: number;
  /** When it may be booked online (0129). */
  online_hours?: WeeklyHours | null;
  online_from?: string | null;
  online_until?: string | null;
};

/** The link editor's five parts, in the order a clinic sets a link up. */
const EDITOR_TABS = ["link", "offer", "timing", "page", "checks"] as const;
type EditorTab = (typeof EDITOR_TABS)[number];

const noSubscribe = () => () => {};
const clientHost = () => window.location.host;
const serverHost = () => "";

const timesOf = (s: ServiceRow): OnlineTimes => ({
  hours: s.online_hours ?? null,
  from: s.online_from ?? null,
  until: s.online_until ?? null,
});

export function BookingLinksClient({
  slug,
  canEdit,
  links,
  doctors,
  services,
  sections,
  questions,
  patientFields,
  patientChanges,
  clinicHours,
}: {
  /** What patients may do with their own visit from its link, and how close to it (0115). */
  patientChanges: { mode: "off" | "cancel" | "cancel_move"; cutoffHours: number };
  slug: string;
  canEdit: boolean;
  links: LinkRow[];
  doctors: { id: string; name: string }[];
  services: ServiceRow[];
  sections: { id: string; name: string; name_ar: string | null }[];
  questions: QuestionRow[];
  patientFields: PatientField[];
  /** The clinic's opening hours: where a service's own online times start from (0129). */
  clinicHours: WeeklyHours;
}) {
  const { t, locale } = useI18n();
  const { toast } = useToast();
  const [editing, setEditing] = useState<Partial<LinkRow> | null>(null);
  const [tab, setTab] = useState<EditorTab>("link");
  const [deleteId, setDeleteId] = useState<string | null>(null);
  const [question, setQuestion] = useState<Partial<QuestionRow> | null>(null);
  const [deleteQuestion, setDeleteQuestion] = useState<QuestionRow | null>(null);
  const [pickField, setPickField] = useState(false);
  const [pending, start] = useTransition();

  const origin = typeof window !== "undefined" ? window.location.origin : "";
  // The site's address is drawn: empty on the server and while the page hydrates, so both agree; then the real one.
  const host = useSyncExternalStore(noSubscribe, clientHost, serverHost);
  const tb = t.bookingSettings;
  const serviceName = (s: { name: string; name_ar: string | null }) =>
    locale === "ar" ? s.name_ar || s.name : s.name;

  /*
    How many services a link actually comes down to.

    The same rule `loadPublicLink` applies, so the screen and the page cannot
    disagree: the link's own selection if it has one, otherwise every service
    that is bookable online. Written here rather than assumed from
    `service_ids.length`, because an empty array means "all of them" and a
    picked service that is not bookable online never reaches the public page.
  */
  const bookable = services.filter((s) => s.bookable_online);
  const offeredBy = (l: Partial<LinkRow>) =>
    l.section_id
      ? bookable.filter((s) => s.section_id === l.section_id)
      : (l.service_ids ?? []).length
        ? bookable.filter((s) => (l.service_ids ?? []).includes(s.id))
        : bookable;
  const picked = editing?.service_ids ?? [];
  /* The sections worth offering: those with a service bookable online, each with how many. */
  const sectionCounts = new Map(sections.map((sec) => [sec.id, bookable.filter((s) => s.section_id === sec.id).length]));
  const usableSections = sections.filter((sec) => (sectionCounts.get(sec.id) ?? 0) > 0);

  /*
    Which of the three ways the link narrows its services: held as its own
    choice (2026-12-03). It used to be read back from the row — a section, else
    picked services, else everything — and "Pick services" with nothing picked
    yet is exactly what "everything" looks like, so the button did nothing and a
    link with sections could never be narrowed to chosen services (nor then to
    the one service that "Skip the service step" needs).
  */
  const [restrictMode, setRestrictMode] = useState<"all" | "section" | "services">("all");
  /*
    What the booking page will list: a service whose online days are over (0129)
    is not on it, so it does not count toward one service or several. Only read
    inside the editor, which opens after hydration, so the browser's date is safe.
  */
  const todayISO = editing ? new Date().toLocaleDateString("en-CA") : "";
  const listedNow = (s: ServiceRow) => !s.online_until || s.online_until >= todayISO;
  const effective = (
    !editing
      ? []
      : restrictMode === "services"
        ? bookable.filter((s) => picked.includes(s.id))
        : restrictMode === "section"
          ? bookable.filter((s) => s.section_id === editing.section_id)
          : bookable
  ).filter(listedNow);
  const effectiveServiceCount = effective.length;

  const openEditor = (row: Partial<LinkRow>) => {
    setTab("link");
    setRestrictMode(row.section_id ? "section" : (row.service_ids ?? []).length ? "services" : "all");
    setEditing(row);
  };

  const chooseRestrict = (mode: "all" | "section" | "services") => {
    if (!editing) return;
    setRestrictMode(mode);
    setEditing({
      ...editing,
      // A section keeps the one already chosen, else the first that has something to book.
      section_id:
        mode === "section"
          ? (editing.section_id && sectionCounts.get(editing.section_id) ? editing.section_id : (usableSections[0]?.id ?? sections[0]?.id ?? null))
          : null,
      service_ids: mode === "services" ? (editing.service_ids ?? []) : [],
    });
  };

  const save = () =>
    start(async () => {
      if (!editing) return;
      // Pick services with none picked would be stored as "every service": say so instead.
      const pickedOnline = bookable.filter((s) => picked.includes(s.id)).map((s) => s.id);
      if (restrictMode === "services" && !pickedOnline.length) {
        setTab("offer");
        toast(tb.pickAtLeastOne, "error");
        return;
      }
      const r = await saveBookingLinkAction(slug, {
        id: editing.id,
        name: editing.name ?? "Default",
        slug: editing.slug ?? "",
        doctorMemberIds: editing.doctor_member_ids ?? [],
        // Exactly what the choice on screen says, and nothing a hidden mode left behind.
        serviceIds: restrictMode === "services" ? pickedOnline : [],
        sectionId: restrictMode === "section" ? (editing.section_id ?? null) : null,
        minNoticeMin: editing.min_notice_min ?? 120,
        maxDaysAhead: editing.max_days_ahead ?? 30,
        slotGranularityMin: editing.slot_granularity_min ?? 30,
        approvalMode: editing.approval_mode ?? "instant",
        active: editing.active ?? true,
        headline: editing.headline ?? "",
        headlineAr: editing.headline_ar ?? "",
        intro: editing.intro ?? "",
        introAr: editing.intro_ar ?? "",
        successNote: editing.success_note ?? "",
        successNoteAr: editing.success_note_ar ?? "",
        showPrices: editing.show_prices ?? true,
        allowAnyDoctor: editing.allow_any_doctor ?? true,
        consentText: editing.consent_text ?? "",
        consentTextAr: editing.consent_text_ar ?? "",
        requireConsent: editing.require_consent ?? false,
        // Each switch only means something for so many services; where it cannot apply it is stored off.
        skipServiceStep: effectiveServiceCount === 1 && !!editing.skip_service_step,
        // `?? true` on the way out as well as in the schema: a row read before
        // this column existed must not be saved back as "verification off".
        requireOtp: editing.require_otp ?? true,
        allowMultipleServices: effectiveServiceCount > 1 && !!editing.allow_multiple_services,
        // `!== false`: a link read before the column existed keeps its band.
        brandHeader: editing.brand_header !== false,
      });
      if (r.error) {
        // The part of the editor the problem is in, so the message is next to what to fix.
        if (r.error === "slug_taken") setTab("link");
        if (r.error === "consent_text_required") setTab("checks");
        toast(
          r.error === "slug_taken"
            ? `${t.admin.slug}!`
            : r.error === "consent_text_required"
              ? tb.consentTextRequired
              : t.common.genericError,
          "error"
        );
        return;
      }
      toast(t.common.saved);
      setEditing(null);
    });

  const saveQuestion = () =>
    start(async () => {
      if (!question?.label?.trim()) return;
      const r = await saveBookingQuestionAction(slug, {
        id: question.id,
        bookingLinkId: question.booking_link_id ?? null,
        label: question.label.trim(),
        labelAr: question.label_ar ?? "",
        help: question.help ?? "",
        helpAr: question.help_ar ?? "",
        fieldType: question.field_type ?? "text",
        options: (question.options ?? []).map((o) => o.trim()).filter(Boolean),
        optionsAr: (question.options_ar ?? []).map((o) => o.trim()),
        required: !!question.required,
        serviceIds: question.service_ids ?? [],
        patientFieldKey: question.patient_field_key || null,
        active: question.active !== false,
      });
      if (r.error) {
        toast(
          r.error === "options_required"
            ? tb.optionsRequired
            : r.error === "unknown_field"
              ? t.common.genericError
              : t.common.genericError,
          "error"
        );
        return;
      }
      toast(t.common.saved);
      setQuestion(null);
    });

  const moveQuestion = (id: string, direction: "up" | "down") =>
    start(async () => {
      await moveBookingQuestionAction(slug, id, direction);
    });

  const needsOptions =
    question?.field_type === "select" || question?.field_type === "multiselect";

  /* What a link offers, in a line of short facts under its name. */
  const linkFacts = (l: LinkRow) => {
    const docs = l.doctor_member_ids ?? [];
    const offered = offeredBy(l);
    const section = l.section_id ? sections.find((s) => s.id === l.section_id) : null;
    return [
      {
        icon: Stethoscope,
        text: !docs.length
          ? tb.everyDoctor
          : docs.length === 1
            ? (doctors.find((d) => d.id === docs[0])?.name ?? tb.nDoctors.replace("{n}", "1"))
            : tb.nDoctors.replace("{n}", String(docs.length)),
      },
      {
        icon: ListChecks,
        text: section
          ? serviceName(section)
          : (l.service_ids ?? []).length
            ? offered.length === 1
              ? serviceName(offered[0])
              : tb.nServices.replace("{n}", String(offered.length))
            : tb.everyService,
      },
      {
        icon: Clock,
        text: l.min_notice_min > 0 ? tb.noticeHours.replace("{n}", String(Math.round((l.min_notice_min / 60) * 10) / 10)) : tb.noNotice,
      },
      { icon: CalendarDays, text: tb.daysAhead.replace("{n}", String(l.max_days_ahead)) },
    ];
  };

  const copyLink = async (l: LinkRow) => {
    await navigator.clipboard.writeText(`${origin}/book/${l.slug}`);
    toast(tb.copied);
  };

  return (
    /*
      `grid-cols-1`, not a bare `grid`. An implicit grid track is `auto`, which
      is bounded below by its widest item's min-content width — so a card with a
      header that cannot shrink widens the track and the whole page scrolls
      sideways on a 320px phone. `grid-cols-1` is `minmax(0, 1fr)`, which clamps
      the track to the container and lets the card shrink instead.
    */
    <div className="grid grid-cols-1 gap-5">
      <Card>
        <CardHeader
          title={tb.title}
          sub={tb.sub}
          action={
            canEdit && (
              <Button size="sm" onClick={() => openEditor({ min_notice_min: 120, max_days_ahead: 30, slot_granularity_min: 30, approval_mode: "instant", active: true, service_ids: [], doctor_member_ids: [], show_prices: true, allow_any_doctor: true, require_consent: false })}>
                <Plus className="h-4 w-4" />
                {tb.addLink}
              </Button>
            )
          }
        />
        <ul className="divide-y divide-line">
          {links.map((l) => (
            <li key={l.id} className={`px-4 py-4 sm:px-5 ${l.active ? "" : "opacity-60"}`} data-booking-link={l.slug}>
              <div className="flex items-start gap-3">
                <span className="grid h-10 w-10 shrink-0 place-items-center rounded-ctl bg-brand-50 text-brand-700" aria-hidden>
                  <Link2 className="h-[18px] w-[18px]" />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="min-w-0 break-words text-[0.9375rem] font-semibold">{l.name}</span>
                    <Badge status={l.approval_mode === "instant" ? "confirmed" : "pending"}>
                      {l.approval_mode === "instant" ? tb.instant : tb.manual}
                    </Badge>
                    {!l.active && <Badge status="cancelled">{t.common.inactive}</Badge>}
                  </div>
                  {/* The address, whole: a slug is one unbroken token, so it needs somewhere to break. */}
                  <button
                    type="button"
                    onClick={() => copyLink(l)}
                    className="group mt-1.5 inline-flex max-w-full items-center gap-1.5 rounded-md bg-sunken px-2 py-1 text-start text-[0.8125rem] text-ink-700 hover:text-ink-900"
                    dir="ltr"
                    aria-label={tb.copyLink}
                  >
                    <span className="min-w-0 break-all">
                      <span className="text-ink-500">{host}/book/</span>
                      {l.slug}
                    </span>
                    <Copy className="h-3.5 w-3.5 shrink-0 text-ink-400 group-hover:text-ink-700" />
                  </button>
                  <div className="mt-2 flex flex-wrap gap-x-3.5 gap-y-1 text-[0.8125rem] text-ink-500" data-link-facts>
                    {linkFacts(l).map(({ icon: Icon, text }, i) => (
                      <span key={i} className="inline-flex min-w-0 items-center gap-1.5">
                        <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden />
                        <span className="min-w-0 break-words">{text}</span>
                      </span>
                    ))}
                  </div>
                </div>
              </div>
              {/* Under the text, never beside it: a row of buttons beside a name crushes the name on a phone. */}
              <div className="mt-3 flex flex-wrap items-center gap-1.5 sm:ps-[3.25rem]">
                <Button variant="outline" size="sm" onClick={() => copyLink(l)}>
                  <Copy className="h-3.5 w-3.5" />
                  {tb.copyLink}
                </Button>
                <a
                  href={`/book/${l.slug}`}
                  target="_blank"
                  rel="noreferrer"
                  className={buttonClass({ variant: "outline", size: "sm" })}
                >
                  <ExternalLink className="h-3.5 w-3.5" />
                  {tb.openPage}
                </a>
                {canEdit && (
                  <>
                    <Button variant="outline" size="sm" onClick={() => openEditor(l)} data-edit-link={l.slug}>
                      <Pencil className="h-3.5 w-3.5" />
                      {t.common.edit}
                    </Button>
                    {links.length > 1 && (
                      <Button variant="ghost" size="icon" aria-label={t.common.delete} onClick={() => setDeleteId(l.id)}>
                        <Trash2 className="h-4 w-4 text-danger" />
                      </Button>
                    )}
                  </>
                )}
              </div>
            </li>
          ))}
        </ul>
      </Card>

      {/* ------------------------------------------- when each service is booked (0129) */}
      <ServiceTimesCard slug={slug} canEdit={canEdit} services={bookable} clinicHours={clinicHours} />

      {/* ------------------------------------- changes by the patient (0115) */}
      <PatientChangesCard slug={slug} canEdit={canEdit} initial={patientChanges} />

      {/* ------------------------------------------------------- the questions */}
      <Card>
        <CardHeader
          title={tb.questionsTitle}
          sub={tb.questionsSub}
          action={
            canEdit && (
              <div className="flex flex-wrap items-center gap-1.5">
                {/*
                  Two doors to the same thing, because there are two ways a
                  clinic arrives here. Either it has a question in mind and
                  types it, or it already keeps this on the patient file and
                  wants the patient to fill it in themselves — and the second
                  should not mean retyping a field that already exists.
                */}
                {patientFields.length > 0 && (
                  <Button variant="outline" size="sm" onClick={() => setPickField(true)}>
                    <ListPlus className="h-4 w-4" />
                    {tb.fromPatientFields}
                  </Button>
                )}
                <Button size="sm" onClick={() => setQuestion({ field_type: "text", options: [], options_ar: [], service_ids: [], required: false, active: true, booking_link_id: null })}>
                  <Plus className="h-4 w-4" />
                  {tb.addQuestion}
                </Button>
              </div>
            )
          }
        />
        {questions.length === 0 ? (
          <div className="p-5">
            <EmptyState
              icon={<ClipboardList />}
              title={tb.noQuestions}
              body={tb.noQuestionsBody}
            />
          </div>
        ) : (
          <ul className="divide-y divide-line">
            {questions.map((q, i) => {
              const link = links.find((l) => l.id === q.booking_link_id);
              const mapped = patientFields.find((f) => f.key === q.patient_field_key);
              return (
                <li
                  key={q.id}
                  className={`flex flex-wrap items-center gap-3 px-5 py-3 ${q.active ? "" : "opacity-50"}`}
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      {/* A question is a sentence a clinic wrote; it has to be
                          able to break rather than push the row sideways. */}
                      <span className="min-w-0 break-words text-sm font-medium">
                        {locale === "ar" ? q.label_ar || q.label : q.label}
                      </span>
                      <Badge status="neutral">{tb.types[q.field_type]}</Badge>
                      {q.required && <Badge status="brand">{tb.required}</Badge>}
                      {!q.active && <Badge status="cancelled">{t.common.inactive}</Badge>}
                    </div>
                    <div className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[0.8125rem] text-ink-500">
                      <span className="inline-flex items-center gap-1">
                        <Link2 className="h-3.5 w-3.5" />
                        {link ? link.name : tb.allLinks}
                      </span>
                      {q.service_ids.length > 0 && (
                        <span className="min-w-0 break-words">
                          {tb.onlyForServices}:{" "}
                          {q.service_ids
                            .map((id) => services.find((s) => s.id === id))
                            .filter(Boolean)
                            .map((s) => serviceName(s!))
                            .join("، ")}
                        </span>
                      )}
                      {mapped && (
                        <span>
                          {tb.savesTo}: {locale === "ar" ? mapped.label_ar || mapped.label : mapped.label}
                        </span>
                      )}
                    </div>
                  </div>
                  {canEdit && (
                    <div className="flex items-center gap-1.5">
                      <Button
                        variant="ghost"
                        size="icon"
                        aria-label={tb.moveUp}
                        disabled={i === 0 || pending}
                        onClick={() => moveQuestion(q.id, "up")}
                      >
                        <ChevronUp className="h-4 w-4" />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon"
                        aria-label={tb.moveDown}
                        disabled={i === questions.length - 1 || pending}
                        onClick={() => moveQuestion(q.id, "down")}
                      >
                        <ChevronDown className="h-4 w-4" />
                      </Button>
                      <Button variant="ghost" size="icon" aria-label={t.common.edit} onClick={() => setQuestion(q)}>
                        <Pencil className="h-4 w-4" />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon"
                        aria-label={t.common.delete}
                        onClick={() => setDeleteQuestion(q)}
                      >
                        <Trash2 className="h-4 w-4 text-danger" />
                      </Button>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </Card>

      {/* ------------------------------------------------------- link editor */}
      {/*
        Five parts, one at a time (Yamen, 2026-12-03: "make the editing page of
        the online booking link more organized"). It was one long form of
        twenty-odd controls in no particular order; now each part answers one
        question — which link, who and what, when, what the page says, what is
        checked — and Save stays at the bottom whichever part is open.
      */}
      <Modal
        open={!!editing}
        onClose={() => setEditing(null)}
        title={editing?.id ? editing.name || t.common.edit : tb.addLink}
        wide
        footer={
          editing && (
            <>
              <Button variant="outline" onClick={() => setEditing(null)}>{t.common.cancel}</Button>
              <Button onClick={save} loading={pending} disabled={!editing.slug || !editing.name} data-save-link>
                {t.common.save}
              </Button>
            </>
          )
        }
      >
        {editing && (
          <div className="grid grid-cols-1 gap-5" data-link-editor={tab}>
            {/* Held under the title as the form scrolls (the title bar is 3.5rem and a hairline). */}
            <div className="sticky top-[calc(3.5rem+1px)] z-[5] -mx-5 -mt-4 min-w-0 bg-surface px-3 pt-1 sm:px-4">
              <Tabs
                tabs={EDITOR_TABS.map((k) => ({ key: k, label: tb.tabs[k] }))}
                active={tab}
                onChange={(k) => setTab(k as EditorTab)}
              />
            </div>

            {/* ---- the link: its name, its address, whether it books at once, whether it is on */}
            {tab === "link" && (
              <div className="grid grid-cols-1 gap-5">
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <Field label={tb.linkName} required>
                    <Input value={editing.name ?? ""} onChange={(e) => setEditing({ ...editing, name: e.target.value })} data-link-name />
                  </Field>
                  <Field label={tb.pageAddress} hint={tb.pageAddressHint} required>
                    <div
                      dir="ltr"
                      className="flex h-10 min-w-0 items-stretch overflow-hidden rounded-ctl border border-line bg-surface transition-[border-color,box-shadow] focus-within:border-brand-600 focus-within:shadow-[0_0_0_3px_rgb(105_137_166/0.30)] hover:border-line-strong"
                    >
                      <span className="flex max-w-[45%] shrink-0 items-center truncate border-e border-line bg-sunken px-2.5 text-[0.8125rem] text-ink-500">
                        /book/
                      </span>
                      <input
                        className="min-w-0 flex-1 bg-transparent px-2.5 text-base text-ink-900 outline-none md:text-sm"
                        value={editing.slug ?? ""}
                        onChange={(e) =>
                          setEditing({ ...editing, slug: e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, "-") })
                        }
                        data-link-slug
                      />
                    </div>
                  </Field>
                </div>

                <ChoiceCards
                  label={tb.approval}
                  value={editing.approval_mode ?? "instant"}
                  onChange={(v) => setEditing({ ...editing, approval_mode: v })}
                  options={[
                    { value: "instant", label: tb.instant, hint: tb.instantHint },
                    { value: "approval", label: tb.manual, hint: tb.manualHint },
                  ]}
                />

                <ToggleRow
                  label={t.common.active}
                  hint={tb.activeHint}
                  checked={editing.active ?? true}
                  onChange={(v) => setEditing({ ...editing, active: v })}
                />
              </div>
            )}

            {/* ---- who and what: the doctors, the services, and how the patient picks them */}
            {tab === "offer" && (
              <div className="grid grid-cols-1 gap-6">
                {doctors.length > 0 && (
                  <Part icon={Stethoscope} title={tb.restrictDoctor}>
                    {/*
                      A set, not a choice. A clinic with three dentists and two
                      paediatricians wants a link for each pair, which a single
                      select could not say at all — it could only offer one doctor
                      or the whole clinic. Nothing ticked still means everyone, the
                      same rule the service chips below use.
                    */}
                    <div className="flex flex-wrap gap-2">
                      {doctors.map((d) => {
                        const on = (editing.doctor_member_ids ?? []).includes(d.id);
                        return (
                          <Chip
                            key={d.id}
                            on={on}
                            onClick={() =>
                              setEditing({
                                ...editing,
                                doctor_member_ids: on
                                  ? (editing.doctor_member_ids ?? []).filter((x) => x !== d.id)
                                  : [...(editing.doctor_member_ids ?? []), d.id],
                              })
                            }
                          >
                            {d.name}
                          </Chip>
                        );
                      })}
                    </div>
                    <p className="text-[0.8125rem] text-ink-500">
                      {(editing.doctor_member_ids ?? []).length === 0 ? tb.allDoctorsHint : tb.someDoctorsHint}
                    </p>
                    <ToggleRow
                      label={tb.allowAnyDoctor}
                      hint={tb.allowAnyDoctorHint}
                      checked={editing.allow_any_doctor !== false}
                      onChange={(v) => setEditing({ ...editing, allow_any_doctor: v })}
                    />
                  </Part>
                )}

                {services.length > 0 && (
                  <Part icon={ListChecks} title={tb.servicesTitle}>
                    {bookable.length === 0 ? (
                      <p className="text-[0.8125rem] text-st-pending">{tb.timesNone}</p>
                    ) : (
                      <>
                        {/*
                          Three ways to answer, one at a time. A section is the
                          durable answer — it keeps meaning "the dentistry page"
                          when a dental service is added next month, where a
                          hand-picked list goes stale. "One section" only where
                          the clinic has sections.
                        */}
                        <div className="flex w-full rounded-full bg-sunken p-0.5" role="radiogroup" aria-label={tb.servicesTitle} data-restrict-mode={restrictMode}>
                          {(
                            [
                              ["all", tb.restrictAll],
                              ...(sections.length > 0 ? ([["section", tb.restrictSection]] as const) : []),
                              ["services", tb.restrictPick],
                            ] as const
                          ).map(([mode, label]) => (
                            <button
                              key={mode}
                              type="button"
                              role="radio"
                              aria-checked={restrictMode === mode}
                              onClick={() => chooseRestrict(mode)}
                              className={`flex min-h-9 min-w-0 flex-1 items-center justify-center rounded-full px-2 text-center text-[0.8125rem] font-semibold leading-tight transition-colors ${
                                restrictMode === mode ? "bg-segment text-ink-900 shadow-card" : "text-ink-500 hover:text-ink-900"
                              }`}
                              data-restrict={mode}
                            >
                              {label}
                            </button>
                          ))}
                        </div>

                        {restrictMode === "section" && (
                          <Select
                            value={editing.section_id ?? ""}
                            onChange={(e) => setEditing({ ...editing, section_id: e.target.value || null })}
                            data-restrict-section
                          >
                            {sections.map((sec) => (
                              <option key={sec.id} value={sec.id} disabled={!sectionCounts.get(sec.id)}>
                                {serviceName(sec)} · {sectionCounts.get(sec.id) ?? 0}
                              </option>
                            ))}
                          </Select>
                        )}

                        {restrictMode === "services" && (
                          <div className="grid grid-cols-1 gap-2" data-restrict-services>
                            {/* Only what can be booked online: a service the page never shows would be a pick that does nothing. */}
                            <ServiceChips
                              services={bookable}
                              sections={sections}
                              selected={picked}
                              onToggle={(id) =>
                                setEditing({
                                  ...editing,
                                  section_id: null,
                                  service_ids: picked.includes(id) ? picked.filter((x) => x !== id) : [...picked, id],
                                })
                              }
                            />
                            {services.length > bookable.length && <p className="text-xs text-ink-500">{tb.onlyOnlineListed}</p>}
                          </div>
                        )}

                        {/* What the choice comes to, in the patient's terms. */}
                        <p
                          className={`rounded-ctl px-3 py-2.5 text-[0.8125rem] ${
                            effectiveServiceCount ? "bg-sunken text-ink-700" : "border border-st-pending/30 bg-st-pending-soft text-st-pending"
                          }`}
                          data-link-offers={effectiveServiceCount}
                        >
                          {effectiveServiceCount === 0
                            ? restrictMode === "services"
                              ? tb.pickAtLeastOne
                              : tb.offersNone
                            : effectiveServiceCount === 1
                              ? tb.offersOne.replace("{name}", serviceName(effective[0]))
                              : tb.offersMany
                                  .replace("{n}", String(effectiveServiceCount))
                                  .replace("{list}", effective.map(serviceName).join(locale === "ar" ? "، " : ", "))}
                        </p>

                        {/* Some of these book only at set times (0129): said here, set once below this editor. */}
                        {effective.some((s) => isTimed(timesOf(s))) && (
                          <p className="flex items-start gap-1.5 text-[0.8125rem] text-ink-500" data-link-timed>
                            <CalendarClock className="mt-[3px] h-3.5 w-3.5 shrink-0" aria-hidden />
                            {tb.timedInLink.replace("{n}", String(effective.filter((s) => isTimed(timesOf(s))).length))}
                          </p>
                        )}

                        {/*
                          The switch that fits what the link comes to, and only that
                          one: skipping the choice when there is one service to
                          book, several in one visit when there are more (0106).
                          Each was shown always and quietly did nothing otherwise.
                        */}
                        {effectiveServiceCount === 1 && (
                          <div data-skip-step>
                            <ToggleRow
                              label={tb.skipServiceStep}
                              hint={tb.skipServiceStepHint}
                              checked={!!editing.skip_service_step}
                              onChange={(v) => setEditing({ ...editing, skip_service_step: v })}
                            />
                          </div>
                        )}
                        {effectiveServiceCount > 1 && (
                          <div data-allow-multiple>
                            <ToggleRow
                              label={tb.allowMultiple}
                              hint={tb.allowMultipleHint}
                              checked={!!editing.allow_multiple_services}
                              onChange={(v) => setEditing({ ...editing, allow_multiple_services: v })}
                            />
                          </div>
                        )}
                      </>
                    )}
                  </Part>
                )}
              </div>
            )}

            {/* ---- when: how soon, how far ahead, how often */}
            {tab === "timing" && (
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
                {/*
                  Entered in hours, stored in minutes.

                  Nobody thinks about booking notice in minutes — it is "two
                  hours" or "a day", and 120 in a box labelled minutes is a small
                  arithmetic problem every time the page is opened. The column
                  stays `min_notice_min` because the slot engine works in minutes.

                  Halves are allowed so the existing 90s and 30s survive a round
                  trip; `Math.round` on the way back keeps the stored value a
                  whole number of minutes.
                */}
                <Field label={tb.minNotice} hint={tb.minNoticeHint}>
                  <Unit unit={tb.hoursUnit}>
                    <NumberInput dir="ltr" className="pr-16" min={0} step={0.5} value={(editing.min_notice_min ?? 120) / 60}
                      onChange={(v) => setEditing({ ...editing, min_notice_min: Math.round(v * 60) })} />
                  </Unit>
                </Field>
                <Field label={tb.maxDays} hint={tb.maxDaysHint}>
                  <Unit unit={tb.daysUnit}>
                    <NumberInput dir="ltr" className="pr-16" min={1} value={editing.max_days_ahead ?? 30}
                      onChange={(v) => setEditing({ ...editing, max_days_ahead: v })} fallback={30} />
                  </Unit>
                </Field>
                <Field label={tb.granularity} hint={tb.granularityHint}>
                  <Unit unit={tb.minutesUnit}>
                    <NumberInput dir="ltr" className="pr-16" min={5} step={5} value={editing.slot_granularity_min ?? 30}
                      onChange={(v) => setEditing({ ...editing, slot_granularity_min: v })} fallback={30} />
                  </Unit>
                </Field>
              </div>
            )}

            {/* ---- the page: its words, in both languages side by side, and how it looks */}
            {tab === "page" && (
              <div className="grid grid-cols-1 gap-6">
                <Part icon={LayoutTemplate} title={tb.pageCopy} hint={tb.pageCopyHint}>
                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                    <Field label={tb.headline} hint={t.common.optional}>
                      <Input value={editing.headline ?? ""} onChange={(e) => setEditing({ ...editing, headline: e.target.value })} />
                    </Field>
                    <Field label={tb.headlineAr} hint={t.common.optional}>
                      <Input dir="rtl" value={editing.headline_ar ?? ""} onChange={(e) => setEditing({ ...editing, headline_ar: e.target.value })} />
                    </Field>
                    <Field label={tb.intro} hint={t.common.optional}>
                      <Textarea rows={3} value={editing.intro ?? ""} onChange={(e) => setEditing({ ...editing, intro: e.target.value })} />
                    </Field>
                    <Field label={tb.introAr} hint={t.common.optional}>
                      <Textarea dir="rtl" rows={3} value={editing.intro_ar ?? ""} onChange={(e) => setEditing({ ...editing, intro_ar: e.target.value })} />
                    </Field>
                    <Field label={tb.successNote} hint={tb.successNoteHint}>
                      <Textarea rows={3} value={editing.success_note ?? ""} onChange={(e) => setEditing({ ...editing, success_note: e.target.value })} />
                    </Field>
                    <Field label={tb.successNoteAr} hint={t.common.optional}>
                      <Textarea dir="rtl" rows={3} value={editing.success_note_ar ?? ""} onChange={(e) => setEditing({ ...editing, success_note_ar: e.target.value })} />
                    </Field>
                  </div>
                </Part>
                <div className="grid grid-cols-1 gap-3">
                  <div data-brand-header>
                    <ToggleRow
                      label={tb.brandHeader}
                      hint={tb.brandHeaderHint}
                      checked={editing.brand_header !== false}
                      onChange={(v) => setEditing({ ...editing, brand_header: v })}
                    />
                  </div>
                  <ToggleRow
                    label={tb.showPrices}
                    hint={tb.showPricesHint}
                    checked={editing.show_prices !== false}
                    onChange={(v) => setEditing({ ...editing, show_prices: v })}
                  />
                </div>
              </div>
            )}

            {/* ---- what is checked before a booking is made */}
            {tab === "checks" && (
              <div className="grid grid-cols-1 gap-6">
                {/*
                  The only setting here that removes a check rather than changing
                  what the page shows — the sentence under it, when off, is what
                  makes it a decision instead of a switch.
                  `!== false` so a link saved before this column existed reads as on.
                */}
                <div className="grid grid-cols-1 gap-3">
                  <ToggleRow
                    label={tb.requireOtp}
                    hint={tb.requireOtpHint}
                    checked={editing.require_otp !== false}
                    onChange={(v) => setEditing({ ...editing, require_otp: v })}
                  />
                  {editing.require_otp === false && (
                    <p className="rounded-ctl border border-st-pending/30 bg-st-pending-soft px-3 py-2 text-[0.8125rem] text-st-pending">{tb.requireOtpOffWarning}</p>
                  )}
                </div>
                <div className="grid grid-cols-1 gap-3 border-t border-line pt-5">
                  <ToggleRow
                    label={tb.requireConsent}
                    hint={tb.requireConsentHint}
                    checked={!!editing.require_consent}
                    onChange={(v) => setEditing({ ...editing, require_consent: v })}
                  />
                  {editing.require_consent && (
                    <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                      <Field label={tb.consentText} required>
                        <Textarea rows={3} value={editing.consent_text ?? ""} onChange={(e) => setEditing({ ...editing, consent_text: e.target.value })} />
                      </Field>
                      <Field label={tb.consentTextAr}>
                        <Textarea dir="rtl" rows={3} value={editing.consent_text_ar ?? ""} onChange={(e) => setEditing({ ...editing, consent_text_ar: e.target.value })} />
                      </Field>
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
        )}
      </Modal>
      {/* --------------------------------------------------- question editor */}
      <Modal
        open={!!question}
        onClose={() => setQuestion(null)}
        title={question?.id ? t.common.edit : tb.addQuestion}
        wide
      >
        {question && (
          <div className="grid grid-cols-1 gap-4">
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <Field label={tb.questionLabel} required>
                <Input
                  value={question.label ?? ""}
                  onChange={(e) => setQuestion({ ...question, label: e.target.value })}
                />
              </Field>
              <Field label={tb.questionLabelAr} hint={t.common.optional}>
                <Input
                  dir="rtl"
                  value={question.label_ar ?? ""}
                  onChange={(e) => setQuestion({ ...question, label_ar: e.target.value })}
                />
              </Field>
              <Field label={tb.questionHelp} hint={tb.questionHelpHint}>
                <Input
                  value={question.help ?? ""}
                  onChange={(e) => setQuestion({ ...question, help: e.target.value })}
                />
              </Field>
              <Field label={tb.questionHelpAr} hint={t.common.optional}>
                <Input
                  dir="rtl"
                  value={question.help_ar ?? ""}
                  onChange={(e) => setQuestion({ ...question, help_ar: e.target.value })}
                />
              </Field>
            </div>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <Field label={tb.answerType}>
                <Select
                  value={question.field_type ?? "text"}
                  onChange={(e) =>
                    setQuestion({ ...question, field_type: e.target.value as QuestionType })
                  }
                >
                  {QUESTION_TYPES.map((ft) => (
                    <option key={ft} value={ft}>
                      {tb.types[ft]}
                    </option>
                  ))}
                </Select>
              </Field>
              <Field label={tb.askOn}>
                <Select
                  value={question.booking_link_id ?? ""}
                  onChange={(e) =>
                    setQuestion({ ...question, booking_link_id: e.target.value || null })
                  }
                >
                  <option value="">{tb.allLinks}</option>
                  {links.map((l) => (
                    <option key={l.id} value={l.id}>
                      {l.name}
                    </option>
                  ))}
                </Select>
              </Field>
            </div>

            {needsOptions && (
              <Field label={tb.options} hint={tb.optionsHint}>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <Textarea
                    rows={4}
                    dir="ltr"
                    value={(question.options ?? []).join("\n")}
                    onChange={(e) =>
                      setQuestion({ ...question, options: e.target.value.split("\n") })
                    }
                  />
                  <Textarea
                    rows={4}
                    dir="rtl"
                    placeholder={tb.optionsArPlaceholder}
                    value={(question.options_ar ?? []).join("\n")}
                    onChange={(e) =>
                      setQuestion({ ...question, options_ar: e.target.value.split("\n") })
                    }
                  />
                </div>
              </Field>
            )}

            <Field label={tb.onlyForServices} hint={tb.onlyForServicesHint}>
              <ServiceChips
                services={services}
                sections={sections}
                selected={question.service_ids ?? []}
                onToggle={(id) =>
                  setQuestion({
                    ...question,
                    service_ids: (question.service_ids ?? []).includes(id)
                      ? (question.service_ids ?? []).filter((x) => x !== id)
                      : [...(question.service_ids ?? []), id],
                  })
                }
              />
            </Field>

            <Field label={tb.savesTo} hint={tb.savesToHint}>
              <Select
                value={question.patient_field_key ?? ""}
                onChange={(e) =>
                  setQuestion({ ...question, patient_field_key: e.target.value || null })
                }
              >
                <option value="">{tb.appointmentOnly}</option>
                {patientFields.map((f) => (
                  <option key={f.key} value={f.key}>
                    {locale === "ar" ? f.label_ar || f.label : f.label}
                  </option>
                ))}
              </Select>
            </Field>

            <div className="grid grid-cols-1 gap-3">
              <ToggleRow
                label={tb.required}
                hint={tb.requiredHint}
                checked={!!question.required}
                onChange={(v) => setQuestion({ ...question, required: v })}
              />
              <ToggleRow
                label={t.common.active}
                hint={tb.questionActiveHint}
                checked={question.active !== false}
                onChange={(v) => setQuestion({ ...question, active: v })}
              />
            </div>

            <div className="flex justify-end gap-2">
              <Button variant="outline" onClick={() => setQuestion(null)}>
                {t.common.cancel}
              </Button>
              <Button onClick={saveQuestion} loading={pending} disabled={!question.label?.trim()}>
                {t.common.save}
              </Button>
            </div>
          </div>
        )}
      </Modal>

      {/* ------------------------------------------- pick a patient field */}
      <Modal open={pickField} onClose={() => setPickField(false)} title={tb.fromPatientFields}>
        <p className="mb-3 text-[0.8125rem] text-ink-500">{tb.fromPatientFieldsHint}</p>
        <ul className="divide-y divide-line">
          {patientFields.map((f) => {
            // A field already asked on this page is not offered twice.
            const used = questions.some((q) => q.patient_field_key === f.key);
            return (
              <li key={f.key} className="flex items-center gap-3 py-2.5">
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-medium">
                    {locale === "ar" ? f.label_ar || f.label : f.label}
                  </div>
                  <div className="text-[0.75rem] text-ink-500">
                    {tb.types[(f.field_type as QuestionType) ?? "text"] ?? f.field_type}
                  </div>
                </div>
                {used ? (
                  <Badge status="neutral">{tb.alreadyAsked}</Badge>
                ) : (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      /*
                        Prefilled from the definition, then fully editable. The
                        wording a clinic uses on its own file is not always the
                        wording it wants to put to a patient — "DOB" on the
                        profile, "Your date of birth" on the booking page.
                      */
                      setPickField(false);
                      setQuestion({
                        label: f.label,
                        label_ar: f.label_ar ?? "",
                        field_type: (QUESTION_TYPES as readonly string[]).includes(f.field_type)
                          ? (f.field_type as QuestionType)
                          : "text",
                        options: f.options ?? [],
                        options_ar: [],
                        service_ids: [],
                        required: false,
                        active: true,
                        booking_link_id: null,
                        patient_field_key: f.key,
                      });
                    }}
                  >
                    <Plus className="h-3.5 w-3.5" />
                    {tb.addQuestion}
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
      </Modal>

      <ConfirmDialog
        open={!!deleteId}
        onClose={() => setDeleteId(null)}
        title={t.common.confirmDeleteTitle}
        body={t.common.confirmDeleteBody}
        confirmLabel={t.common.delete}
        cancelLabel={t.common.cancel}
        onConfirm={async () => {
          if (deleteId) {
            await deleteBookingLinkAction(slug, deleteId);
            setDeleteId(null);
          }
        }}
      />

      <ConfirmDialog
        open={!!deleteQuestion}
        onClose={() => setDeleteQuestion(null)}
        title={t.common.confirmDeleteTitle}
        body={tb.deleteQuestionBody}
        confirmLabel={t.common.delete}
        cancelLabel={t.common.cancel}
        onConfirm={async () => {
          if (deleteQuestion) {
            await deleteBookingQuestionAction(slug, deleteQuestion.id);
            setDeleteQuestion(null);
          }
        }}
      />
    </div>
  );
}

/**
 * A switch and its name. Inside Settings its explanation folds behind a "?",
 * like every field's: the editor reads as names and switches.
 */
function ToggleRow({
  label,
  hint,
  checked,
  onChange,
}: {
  label: string;
  hint?: string;
  checked: boolean;
  onChange: (v: boolean) => void;
}) {
  const folded = useFoldedHints() && !!hint;
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <label className="flex items-start gap-2.5">
      <Toggle checked={checked} onChange={onChange} label={label} />
      <span className="min-w-0 pt-px">
        <span className="flex items-center gap-1 text-[0.84375rem] font-medium text-ink-900">
          <span className="min-w-0">{label}</span>
          {folded && <HintToggle open={open} onToggle={() => setOpen((o) => !o)} controls={id} />}
        </span>
        {hint && (
          <span id={id} hidden={folded && !open} className="mt-0.5 block text-xs text-ink-500">
            {hint}
          </span>
        )}
      </span>
    </label>
  );
}

/** One part of an editor: an icon, a name, and what belongs under it. */
function Part({
  icon: Icon,
  title,
  hint,
  children,
}: {
  icon: React.ComponentType<{ className?: string }>;
  title: string;
  hint?: string;
  children: React.ReactNode;
}) {
  const folded = useFoldedHints() && !!hint;
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <section className="grid grid-cols-1 gap-3">
      <div>
        <h3 className="flex items-center gap-2 text-[0.875rem] font-semibold text-ink-900">
          <span className="grid h-7 w-7 shrink-0 place-items-center rounded-lg bg-brand-50 text-brand-700" aria-hidden>
            <Icon className="h-4 w-4" />
          </span>
          <span className="min-w-0">{title}</span>
          {folded && <HintToggle open={open} onToggle={() => setOpen((o) => !o)} controls={id} />}
        </h3>
        {hint && (
          <p id={id} hidden={folded && !open} className="mt-1 text-xs text-ink-500">
            {hint}
          </p>
        )}
      </div>
      {children}
    </section>
  );
}

/** A choice among several, any number on: a doctor, a way to narrow the services. */
function Chip({ on, onClick, children }: { on: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      aria-pressed={on}
      onClick={onClick}
      className={`inline-flex min-h-9 items-center gap-1.5 rounded-full border px-3.5 text-[0.8125rem] font-medium transition-colors ${
        on ? "border-brand-600 bg-brand-50 text-brand-700" : "border-line-strong text-ink-700 hover:bg-sunken"
      }`}
    >
      {on && <Check className="h-3.5 w-3.5 shrink-0" aria-hidden />}
      {children}
    </button>
  );
}

/** Two or three named answers side by side, each with the line that tells them apart. */
function ChoiceCards<T extends string>({
  label,
  value,
  onChange,
  options,
}: {
  label: string;
  value: T;
  onChange: (v: T) => void;
  options: { value: T; label: string; hint?: string }[];
}) {
  return (
    <div className="grid grid-cols-1 gap-1.5" role="radiogroup" aria-label={label}>
      <span className="text-[0.8125rem] font-semibold text-ink-900">{label}</span>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        {options.map((o) => {
          const on = value === o.value;
          return (
            <button
              key={o.value}
              type="button"
              role="radio"
              aria-checked={on}
              onClick={() => onChange(o.value)}
              className={`flex items-start gap-3 rounded-lg border px-3.5 py-3 text-start transition-colors ${
                on ? "border-brand-600 bg-brand-50" : "border-line hover:bg-sunken"
              }`}
              data-choice={o.value}
            >
              <span
                className={`mt-0.5 grid h-4 w-4 shrink-0 place-items-center rounded-full border-2 ${on ? "border-brand-600" : "border-line-strong"}`}
                aria-hidden
              >
                {on && <span className="h-2 w-2 rounded-full bg-brand-600" />}
              </span>
              <span className="min-w-0">
                <span className="block text-sm font-medium text-ink-900">{o.label}</span>
                {o.hint && <span className="mt-0.5 block text-[0.8125rem] text-ink-500">{o.hint}</span>}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

/**
 * A number box with what it counts written inside it, on its right: the number
 * is typed left to right in either language, so the unit never sits on it.
 */
function Unit({ unit, children }: { unit: string; children: React.ReactNode }) {
  return (
    <div className="relative" dir="ltr">
      {children}
      <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-[0.8125rem] text-ink-500">{unit}</span>
    </div>
  );
}

/* ------------------------------------------------- when each service is booked online (0129) */

/**
 * The services bookable online, each with when it can be booked.
 *
 * Yamen, 2026-12-03: "I want to be able to add a timing for a service on the
 * online booking — a certain service to only appear in a certain time." Set on
 * the service, so every link that offers it keeps to it; the desk is not held
 * to it. Saved on the press and shown at once; a failed save puts it back.
 */
function ServiceTimesCard({
  slug,
  canEdit,
  services,
  clinicHours,
}: {
  slug: string;
  canEdit: boolean;
  services: ServiceRow[];
  clinicHours: WeeklyHours;
}) {
  const { t, locale } = useI18n();
  const { toast } = useToast();
  const tb = t.bookingSettings;
  const [local, setLocal] = useState<Record<string, OnlineTimes>>({});
  const [open, setOpen] = useState<ServiceRow | null>(null);
  const [, start] = useTransition();
  const name = (s: ServiceRow) => (locale === "ar" ? s.name_ar || s.name : s.name);
  const timesFor = (s: ServiceRow) => local[s.id] ?? timesOf(s);

  const save = (s: ServiceRow, next: OnlineTimes) => {
    const had = s.id in local;
    const before = local[s.id];
    setLocal((m) => ({ ...m, [s.id]: next }));
    setOpen(null);
    start(async () => {
      const r = await saveServiceOnlineTimesAction(slug, s.id, next);
      if (r.error) {
        setLocal((m) => {
          const c = { ...m };
          if (had) c[s.id] = before;
          else delete c[s.id];
          return c;
        });
        toast(r.error === "invalid" ? t.hours.invalid : t.common.genericError, "error");
      } else toast(tb.timesSaved);
    });
  };

  return (
    <div data-service-times-card>
      <Card>
        <CardHeader title={tb.timesTitle} sub={tb.timesSub} />
        {services.length === 0 ? (
          <p className="px-5 py-4 text-[0.8125rem] text-ink-500">{tb.timesNone}</p>
        ) : (
          <ul className="divide-y divide-line">
            {services.map((s) => {
              const times = timesFor(s);
              const timed = isTimed(times);
              const when = [describeHours(times.hours, locale), describeDays(times, locale, { from: t.book.onlineFrom, until: t.book.onlineUntil })]
                .filter(Boolean)
                .join(" · ");
              return (
                <li key={s.id} className="flex flex-wrap items-center gap-x-3 gap-y-2 px-5 py-3" data-service-times={s.id} data-timed={timed}>
                  <div className="min-w-0 flex-1 basis-full sm:basis-0">
                    <div className="break-words text-sm font-medium">{name(s)}</div>
                    <div className={`mt-0.5 flex items-start gap-1.5 text-[0.8125rem] tabular-nums ${timed ? "font-medium text-brand-700" : "text-ink-500"}`}>
                      <CalendarClock className="mt-[3px] h-3.5 w-3.5 shrink-0" aria-hidden />
                      <span className="min-w-0 break-words" data-service-times-text>{timed ? when : tb.timesAny}</span>
                    </div>
                  </div>
                  {canEdit && (
                    <Button variant="outline" size="sm" onClick={() => setOpen(s)} data-service-times-edit={s.id}>
                      {timed ? <Pencil className="h-3.5 w-3.5" /> : <Plus className="h-3.5 w-3.5" />}
                      {timed ? t.common.edit : tb.timesSet}
                    </Button>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </Card>
      {open && (
        <ServiceTimesEditor
          key={open.id}
          title={name(open)}
          initial={timesFor(open)}
          clinicHours={clinicHours}
          onClose={() => setOpen(null)}
          onSave={(next) => save(open, next)}
        />
      )}
    </div>
  );
}

function ServiceTimesEditor({
  title,
  initial,
  clinicHours,
  onClose,
  onSave,
}: {
  title: string;
  initial: OnlineTimes;
  clinicHours: WeeklyHours;
  onClose: () => void;
  onSave: (t: OnlineTimes) => void;
}) {
  const { t } = useI18n();
  const tb = t.bookingSettings;
  const [mode, setMode] = useState<"any" | "set">(initial.hours ? "set" : "any");
  // Set times start from the clinic's own week, to be cut down rather than typed out.
  const [hours, setHours] = useState<WeeklyHours>(() =>
    Object.fromEntries(DAY_KEYS.map((d) => [d, (initial.hours ?? clinicHours)[d] ?? []]))
  );
  const [from, setFrom] = useState(initial.from ?? "");
  const [until, setUntil] = useState(initial.until ?? "");
  const [error, setError] = useState("");

  const submit = () => {
    if (mode === "set" && !DAY_KEYS.some((d) => (hours[d] ?? []).length)) return setError(tb.timesNeedADay);
    if (from && until && from > until) return setError(tb.timesDatesOrder);
    onSave({ hours: mode === "set" ? hours : null, from: from || null, until: until || null });
  };

  return (
    <Modal
      open
      onClose={onClose}
      title={title}
      wide
      footer={
        <>
          <Button variant="outline" onClick={onClose}>{t.common.cancel}</Button>
          <Button onClick={submit} data-service-times-save>{t.common.save}</Button>
        </>
      }
    >
      <div className="grid grid-cols-1 gap-5" data-service-times-editor>
        <ChoiceCards
          label={tb.timesTitle}
          value={mode}
          onChange={(v) => {
            setMode(v);
            setError("");
          }}
          options={[
            { value: "any", label: tb.timesAnyChoice, hint: tb.timesAnyChoiceHint },
            { value: "set", label: tb.timesSetChoice, hint: tb.timesSetChoiceHint },
          ]}
        />
        {mode === "set" && (
          <div className="grid grid-cols-1 gap-2" data-service-times-week>
            <WeeklyHoursEditor value={hours} onChange={(v) => (setHours(v), setError(""))} />
            <p className="text-xs text-ink-500">{tb.timesOuterHint}</p>
          </div>
        )}
        <Part icon={CalendarDays} title={tb.timesDates} hint={tb.timesDatesHint}>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field label={tb.timesFirstDay} hint={t.common.optional}>
              <Input type="date" dir="ltr" value={from} max={until || undefined} onChange={(e) => (setFrom(e.target.value), setError(""))} data-service-times-from />
            </Field>
            <Field label={tb.timesLastDay} hint={t.common.optional}>
              <Input type="date" dir="ltr" value={until} min={from || undefined} onChange={(e) => (setUntil(e.target.value), setError(""))} data-service-times-until />
            </Field>
          </div>
        </Part>
        {error && (
          <p className="text-[0.8125rem] font-medium text-danger" role="alert">
            {error}
          </p>
        )}
      </div>
    </Modal>
  );
}

/**
 * What a patient may do with their own visit from its link (0115).
 *
 * Saved on the press and held here meanwhile, so the choice moves when it is
 * tapped; a failed save puts it back.
 */
function PatientChangesCard({
  slug,
  canEdit,
  initial,
}: {
  slug: string;
  canEdit: boolean;
  initial: { mode: "off" | "cancel" | "cancel_move"; cutoffHours: number };
}) {
  const { t } = useI18n();
  const { toast } = useToast();
  const tb = t.bookingSettings;
  const [value, setValue] = useState(initial);
  const [, start] = useTransition();
  const save = (next: typeof value) => {
    const before = value;
    setValue(next);
    start(async () => {
      const r = await savePatientChangesAction(slug, next);
      if (r.error) {
        setValue(before);
        toast(t.common.genericError, "error");
      } else toast(tb.changesSaved);
    });
  };
  const modes = ["cancel_move", "cancel", "off"] as const;
  const cutoffs = [2, 6, 12, 24, 48];
  return (
    <div data-patient-changes={value.mode}>
      <Card>
        <CardHeader title={tb.changesTitle} sub={tb.changesSub} />
        <div className="grid grid-cols-1 gap-4 px-5 pb-5">
          <div className="grid grid-cols-1 gap-2" role="radiogroup" aria-label={tb.changesTitle}>
            {modes.map((m) => (
              <label
                key={m}
                className={`flex cursor-pointer items-start gap-3 rounded-lg border px-3.5 py-3 transition-colors ${
                  value.mode === m ? "border-brand-500 bg-brand-50" : "border-line hover:bg-sunken"
                } ${canEdit ? "" : "pointer-events-none opacity-70"}`}
              >
                <input
                  type="radio"
                  name="patient-changes"
                  className="mt-1 accent-brand-600"
                  checked={value.mode === m}
                  disabled={!canEdit}
                  onChange={() => save({ ...value, mode: m })}
                  data-patient-changes-mode={m}
                />
                <span className="min-w-0">
                  <span className="block text-sm font-medium">{tb.changesModes[m]}</span>
                  <span className="mt-0.5 block text-[0.8125rem] text-ink-500">{tb.changesModeHints[m]}</span>
                </span>
              </label>
            ))}
          </div>
          {value.mode !== "off" && (
            <Field label={tb.changesCutoff} hint={tb.changesCutoffHint}>
              <Select
                value={String(value.cutoffHours)}
                disabled={!canEdit}
                onChange={(e) => save({ ...value, cutoffHours: Number(e.target.value) })}
                data-patient-changes-cutoff
              >
                {[...new Set([...cutoffs, value.cutoffHours])]
                  .sort((a, b) => a - b)
                  .map((h) => (
                    <option key={h} value={h}>
                      {tb.changesCutoffOption.replace("{n}", String(h))}
                    </option>
                  ))}
              </Select>
            </Field>
          )}
        </div>
      </Card>
    </div>
  );
}
