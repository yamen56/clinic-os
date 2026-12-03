"use client";

import { useState, useTransition } from "react";
import { useI18n } from "@/lib/i18n/client";
import { Card, CardHeader } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Field, Input, NumberInput, Select, Toggle } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { EmptyState } from "@/components/ui/misc";
import { Modal, ConfirmDialog } from "@/components/ui/modal";
import { useToast } from "@/components/ui/toast";
import { fmtMoney } from "@/lib/dates";
import type { WeeklyHours } from "@/lib/hours";
import { ANY_TIME, describeDays, describeHours, isTimed, type OnlineTimes } from "@/lib/online-times";
import { ServiceTimesFields, timesDraft, timesFromDraft, type TimesDraft } from "@/components/service-times-fields";
import {
  saveServiceAction,
  toggleServiceAction,
  deleteServiceAction,
  saveSectionAction,
  deleteSectionAction,
  moveSectionAction,
} from "./actions";
import {
  Plus,
  Pencil,
  Trash2,
  Stethoscope,
  ChevronUp,
  ChevronDown,
  LayoutGrid,
  CalendarClock,
} from "lucide-react";

type Service = {
  id: string;
  name: string;
  name_ar: string | null;
  duration_min: number;
  price: string;
  color: string;
  buffer_after_min: number;
  bookable_online: boolean;
  location_kind: "in_person" | "online";
  active: boolean;
  section_id: string | null;
  doctor_ids: string[];
  fee_code: string | null;
  course_sessions: number | null;
  course_interval_days: number | null;
  /** When it can be booked (0129); null hours = whenever the clinic is open. */
  online_hours: WeeklyHours | null;
  online_from: string | null;
  online_until: string | null;
};

type Section = {
  id: string;
  name: string;
  name_ar: string | null;
  color: string;
  active: boolean;
  service_count: number;
};

type Draft = {
  id?: string;
  name: string;
  nameAr: string;
  durationMin: number;
  price: number;
  color: string;
  bufferAfterMin: number;
  bookableOnline: boolean;
  locationKind: "in_person" | "online";
  sectionId: string | null;
  doctorIds: string[];
  feeCode: string;
  /** Given as a course of so many sessions (the treatment coordinator); null is a single visit. */
  courseSessions: number | null;
  courseEvery: number;
  courseUnit: "days" | "weeks";
  /** When it can be booked (0129), as the form holds it. */
  times: TimesDraft;
};

type SectionDraft = { id?: string; name: string; nameAr: string; color: string; active: boolean };

const empty: Draft = {
  name: "",
  nameAr: "",
  durationMin: 30,
  price: 0,
  color: "#0b1220",
  bufferAfterMin: 0,
  bookableOnline: true,
  locationKind: "in_person",
  sectionId: null,
  doctorIds: [],
  feeCode: "",
  courseSessions: null,
  courseEvery: 4,
  courseUnit: "weeks",
  times: timesDraft(ANY_TIME, {}),
};

const emptySection: SectionDraft = { name: "", nameAr: "", color: "#6989a6", active: true };

export function ServicesClient({
  slug,
  canEdit,
  services,
  doctors,
  sections,
  currency,
  coordinator = false,
  clinicHours = {},
}: {
  slug: string;
  canEdit: boolean;
  services: Service[];
  doctors: { id: string; name: string }[];
  sections: Section[];
  currency: string;
  coordinator?: boolean;
  /** The clinic's week, where a service's own times start from. */
  clinicHours?: WeeklyHours;
}) {
  const { t, locale } = useI18n();
  const { toast } = useToast();
  const [draft, setDraft] = useState<Draft | null>(null);
  const [deleteId, setDeleteId] = useState<string | null>(null);
  const [sectionDraft, setSectionDraft] = useState<SectionDraft | null>(null);
  const [deleteSectionId, setDeleteSectionId] = useState<string | null>(null);
  const [pending, start] = useTransition();
  // The service's times: a line until asked for, then the form (rarely set, so it waits behind a button).
  const [timesOpen, setTimesOpen] = useState(false);
  const [timesError, setTimesError] = useState("");

  const label = (x: { name: string; name_ar: string | null }) =>
    locale === "ar" ? x.name_ar || x.name : x.name;
  const timesOf = (s: Service): OnlineTimes => ({ hours: s.online_hours, from: s.online_from, until: s.online_until });
  /** "Sun–Thu 10 am–12 pm · Until 31 Dec 2026", or nothing when the service has no times of its own. */
  const timesText = (x: OnlineTimes) =>
    [describeHours(x.hours, locale), describeDays(x, locale, { from: t.book.onlineFrom, until: t.book.onlineUntil })].filter(Boolean).join(" · ");
  const openDraft = (d: Draft) => {
    setTimesOpen(false);
    setTimesError("");
    setDraft(d);
  };

  const save = () =>
    start(async () => {
      if (!draft) return;
      const { courseEvery, courseUnit, times: timesForm, ...rest } = draft;
      const times = timesFromDraft(timesForm);
      if ("error" in times) {
        setTimesOpen(true);
        setTimesError(times.error === "need_day" ? t.bookingSettings.timesNeedADay : t.bookingSettings.timesDatesOrder);
        return;
      }
      const r = await saveServiceAction(slug, {
        ...rest,
        courseIntervalDays: draft.courseSessions ? Math.max(1, Math.round(courseEvery * (courseUnit === "weeks" ? 7 : 1))) : null,
        times: times.times,
      });
      if (r.error) {
        if (r.error === "invalid_times") {
          setTimesOpen(true);
          setTimesError(t.hours.invalid);
        }
        toast(r.error === "invalid_times" ? t.hours.invalid : t.common.genericError, "error");
        return;
      }
      toast(t.common.saved);
      setDraft(null);
    });

  const saveSection = () =>
    start(async () => {
      if (!sectionDraft) return;
      const r = await saveSectionAction(slug, sectionDraft);
      if (r.error) {
        toast(r.error === "duplicate" ? t.sections.duplicate : t.common.genericError, "error");
        return;
      }
      toast(t.common.saved);
      setSectionDraft(null);
    });

  const moveSection = (id: string, direction: "up" | "down") =>
    start(async () => {
      await moveSectionAction(slug, id, direction);
    });

  /*
    The list as it reads on screen: each section with its services, then an
    unfiled group at the end — and only if something is actually in it. The
    services arrive already ordered, so this only has to cut them into runs.
  */
  const grouped = sections
    .map((sec) => ({ sec, items: services.filter((s) => s.section_id === sec.id) }))
    .concat([{ sec: null as unknown as Section, items: services.filter((s) => !s.section_id) }])
    .filter((g) => g.sec || g.items.length);

  const countLabel = (n: number) =>
    n === 0 ? t.sections.noServices : n === 1 ? t.sections.oneService : t.sections.serviceCount.replace("{n}", String(n));

  const serviceRow = (s: Service) => (
    <li
      key={s.id}
      /* Wraps on a narrow screen: the name, its badges and the row's controls
         together cannot fit 320px, and an unwrappable row sets the width of the
         card around it. */
      className={`spine flex flex-wrap items-center gap-x-3 gap-y-2 px-5 py-3 ${s.active ? "" : "opacity-50"}`}
      style={{ "--spine-color": s.color } as React.CSSProperties}
    >
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="truncate text-sm font-medium">{label(s)}</span>
          {!s.active && <Badge status="cancelled">{t.services.inactive}</Badge>}
          {/* The exception is the news: nearly every service is bookable online, so a badge on each said nothing. */}
          {s.active && !s.bookable_online && <Badge status="neutral">{t.services.notOnline}</Badge>}
        </div>
        <div className="text-[0.8125rem] text-ink-500 tnum">
          {s.duration_min} {t.common.min} · {fmtMoney(Number(s.price), currency, locale)}
          {s.doctor_ids.length > 0 &&
            ` · ${
              s.doctor_ids.length === 1
                ? t.services.doctorsOne
                : s.doctor_ids.length === 2
                  ? t.services.doctorsTwo
                  : t.services.doctorsMany.replace("{n}", String(s.doctor_ids.length))
            }`}
        </div>
        {isTimed(timesOf(s)) && (
          <div className="mt-0.5 flex items-start gap-1.5 text-[0.8125rem] font-medium text-brand-700 tnum" data-service-row-times={s.id}>
            <CalendarClock className="mt-[3px] h-3.5 w-3.5 shrink-0" aria-hidden />
            <span className="min-w-0 break-words">{timesText(timesOf(s))}</span>
          </div>
        )}
      </div>
      {canEdit && (
        <div className="flex items-center gap-1.5">
          {/* Says what the switch is: a bare switch on every row read as decoration (the 11-08 audit). */}
          <span className="text-[0.75rem] font-medium text-ink-500" aria-hidden>
            {t.services.offered}
          </span>
          <Toggle
            checked={s.active}
            label={t.services.offered}
            onChange={async (v) => {
              await toggleServiceAction(slug, s.id, v);
            }}
          />
          <Button
            variant="ghost"
            size="icon"
            aria-label={t.common.edit}
            onClick={() =>
              openDraft({
                id: s.id,
                name: s.name,
                nameAr: s.name_ar ?? "",
                durationMin: s.duration_min,
                price: Number(s.price),
                color: s.color,
                bufferAfterMin: s.buffer_after_min,
                bookableOnline: s.bookable_online,
                locationKind: s.location_kind,
                sectionId: s.section_id,
                doctorIds: s.doctor_ids,
                feeCode: s.fee_code ?? "",
                courseSessions: s.course_sessions,
                ...(s.course_interval_days && s.course_interval_days % 7 === 0
                  ? { courseEvery: s.course_interval_days / 7, courseUnit: "weeks" as const }
                  : { courseEvery: s.course_interval_days ?? 4, courseUnit: s.course_interval_days ? ("days" as const) : ("weeks" as const) }),
                times: timesDraft(timesOf(s), clinicHours),
              })
            }
          >
            <Pencil className="h-4 w-4" />
          </Button>
          <Button variant="ghost" size="icon" aria-label={t.common.delete} onClick={() => setDeleteId(s.id)}>
            <Trash2 className="h-4 w-4 text-danger" />
          </Button>
        </div>
      )}
    </li>
  );

  /*
    Sections organise the services, so once a clinic has some they head the
    page. Until then they are an option most single-specialty clinics never
    take, and a full empty state above the services pushed the list a clinic
    came here to edit below the fold of a laptop. Without sections the card
    is one line under the services: what they are, and the button.
  */
  const sectionsCard =
    sections.length === 0 ? (
      /* The hook is on a wrapper: Card does not pass data-* through. */
      <div className="mt-5" data-sections-empty>
        <Card>
          <CardHeader
            title={t.sections.title}
            sub={t.sections.emptyBody}
            action={
              canEdit && (
                <Button size="sm" variant="outline" onClick={() => setSectionDraft(emptySection)}>
                  <LayoutGrid className="h-4 w-4" />
                  {t.sections.addSection}
                </Button>
              )
            }
          />
        </Card>
      </div>
    ) : (
      <Card className="mb-5">
        <CardHeader
          title={t.sections.title}
          sub={t.sections.sub}
          action={
            canEdit && (
              <Button size="sm" variant="outline" onClick={() => setSectionDraft(emptySection)}>
                <Plus className="h-4 w-4" />
                {t.sections.addSection}
              </Button>
            )
          }
        />
          <ul className="divide-y divide-line">
            {sections.map((sec, i) => (
              <li
                key={sec.id}
                className="spine flex flex-wrap items-center gap-x-3 gap-y-2 px-5 py-3"
                style={{ "--spine-color": sec.color } as React.CSSProperties}
              >
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm font-medium">{label(sec)}</div>
                  <div className="text-[0.8125rem] text-ink-500 tnum">{countLabel(sec.service_count)}</div>
                </div>
                {canEdit && (
                  <div className="flex items-center gap-1.5">
                    <div className="flex flex-col">
                      <Button
                        variant="ghost"
                        size="icon"
                        aria-label={t.sections.moveUp}
                        disabled={i === 0 || pending}
                        onClick={() => moveSection(sec.id, "up")}
                      >
                        <ChevronUp className="h-4 w-4" />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon"
                        aria-label={t.sections.moveDown}
                        disabled={i === sections.length - 1 || pending}
                        onClick={() => moveSection(sec.id, "down")}
                      >
                        <ChevronDown className="h-4 w-4" />
                      </Button>
                    </div>
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label={t.common.edit}
                      onClick={() =>
                        setSectionDraft({
                          id: sec.id,
                          name: sec.name,
                          nameAr: sec.name_ar ?? "",
                          color: sec.color,
                          active: sec.active,
                        })
                      }
                    >
                      <Pencil className="h-4 w-4" />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label={t.common.delete}
                      onClick={() => setDeleteSectionId(sec.id)}
                    >
                      <Trash2 className="h-4 w-4 text-danger" />
                    </Button>
                  </div>
                )}
              </li>
            ))}
          </ul>
      </Card>
    );

  return (
    <>
      {sections.length > 0 && sectionsCard}

      <Card>
        <CardHeader
          title={t.services.title}
          sub={t.services.sub}
          action={
            canEdit && (
              <Button size="sm" onClick={() => openDraft({ ...empty, times: timesDraft(ANY_TIME, clinicHours) })}>
                <Plus className="h-4 w-4" />
                {t.services.addService}
              </Button>
            )
          }
        />
        {services.length === 0 ? (
          <div className="p-5">
            <EmptyState
              icon={<Stethoscope />}
              title={t.services.empty}
              body={t.services.emptyBody}
              action={canEdit ? <Button onClick={() => openDraft({ ...empty, times: timesDraft(ANY_TIME, clinicHours) })}>{t.services.addService}</Button> : undefined}
            />
          </div>
        ) : sections.length === 0 ? (
          /* No sections: the list this screen has always shown, untouched. */
          <ul className="divide-y divide-line">{services.map(serviceRow)}</ul>
        ) : (
          <div className="divide-y divide-line">
            {grouped.map((g) => (
              <div key={g.sec?.id ?? "__unfiled"}>
                <div className="bg-sunken px-5 py-1.5 text-[0.75rem] font-semibold uppercase tracking-wide text-ink-500">
                  {g.sec ? label(g.sec) : t.sections.unfiled}
                </div>
                {g.items.length === 0 ? (
                  <p className="px-5 py-3 text-[0.8125rem] text-ink-400">{t.sections.noServices}</p>
                ) : (
                  <ul className="divide-y divide-line">{g.items.map(serviceRow)}</ul>
                )}
              </div>
            ))}
          </div>
        )}
      </Card>

      {sections.length === 0 && sectionsCard}

      <Modal
        open={!!draft}
        onClose={() => setDraft(null)}
        title={draft?.id ? t.common.edit : t.services.addService}
        wide={timesOpen}
      >
        {draft && (
          <div className="grid grid-cols-1 gap-4">
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label={t.services.name} required>
                <Input value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
              </Field>
              <Field label={t.services.nameAr}>
                <Input dir="rtl" value={draft.nameAr} onChange={(e) => setDraft({ ...draft, nameAr: e.target.value })} />
              </Field>
            </div>
            {sections.length > 0 && (
              <Field label={t.services.section}>
                <Select
                  value={draft.sectionId ?? ""}
                  onChange={(e) => setDraft({ ...draft, sectionId: e.target.value || null })}
                >
                  <option value="">{t.sections.none}</option>
                  {sections.map((sec) => (
                    <option key={sec.id} value={sec.id}>
                      {label(sec)}
                    </option>
                  ))}
                </Select>
              </Field>
            )}
            {/* Same three-across squeeze as the booking link editor: the price
                label carries the currency in it, so it is the first to collide. */}
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
              <Field label={t.services.duration}>
                <NumberInput
                  dir="ltr" min={5} step={5}
                  value={draft.durationMin}
                  fallback={30}
                  onChange={(durationMin) => setDraft({ ...draft, durationMin })}
                />
              </Field>
              <Field label={`${t.services.price} (${currency})`}>
                <NumberInput
                  dir="ltr" min={0} step="0.5"
                  value={draft.price}
                  onChange={(price) => setDraft({ ...draft, price })}
                />
              </Field>
              <Field label={t.services.buffer}>
                <NumberInput
                  dir="ltr" min={0} step={5}
                  value={draft.bufferAfterMin}
                  onChange={(bufferAfterMin) => setDraft({ ...draft, bufferAfterMin })}
                />
              </Field>
            </div>
            {coordinator && (
              <div className="grid gap-2 rounded-ctl border border-line p-3" data-service-course>
                <label className="flex items-center gap-2.5">
                  <Toggle
                    checked={draft.courseSessions !== null}
                    onChange={(v) => setDraft({ ...draft, courseSessions: v ? 6 : null })}
                  />
                  <span className="text-[0.8125rem] font-medium">{t.services.course.toggle}</span>
                </label>
                {draft.courseSessions !== null && (
                  <div className="grid grid-cols-[5rem_auto_5rem_minmax(0,1fr)] items-center gap-2 text-[0.8125rem] text-ink-700">
                    <NumberInput
                      dir="ltr"
                      min={2}
                      max={100}
                      value={draft.courseSessions}
                      fallback={2}
                      onChange={(courseSessions) => setDraft({ ...draft, courseSessions: Math.round(courseSessions) })}
                      aria-label={t.services.course.sessions}
                      data-course-sessions
                    />
                    <span>{t.services.course.sessionsEvery}</span>
                    <NumberInput
                      dir="ltr"
                      min={1}
                      max={draft.courseUnit === "weeks" ? 52 : 365}
                      value={draft.courseEvery}
                      fallback={1}
                      onChange={(courseEvery) => setDraft({ ...draft, courseEvery })}
                      aria-label={t.services.course.every}
                      data-course-every
                    />
                    <Select
                      value={draft.courseUnit}
                      onChange={(e) => setDraft({ ...draft, courseUnit: e.target.value === "days" ? "days" : "weeks" })}
                      aria-label={t.services.course.every}
                    >
                      <option value="weeks">{t.services.course.weeks}</option>
                      <option value="days">{t.services.course.days}</option>
                    </Select>
                  </div>
                )}
                <p className="text-[0.75rem] leading-snug text-ink-500">{t.services.course.hint}</p>
              </div>
            )}
            <Field label={t.services.feeCode} hint={t.services.feeCodeHint}>
              <Input
                dir="ltr"
                maxLength={30}
                value={draft.feeCode}
                onChange={(e) => setDraft({ ...draft, feeCode: e.target.value })}
              />
            </Field>
            <div className="flex items-center gap-6">
              <Field label={t.services.color}>
                <input
                  type="color"
                  value={draft.color}
                  onChange={(e) => setDraft({ ...draft, color: e.target.value })}
                  className="h-9 w-14 cursor-pointer rounded-md border border-line-strong"
                />
              </Field>
              <label className="flex items-center gap-2.5 pt-5">
                <Toggle checked={draft.bookableOnline} onChange={(v) => setDraft({ ...draft, bookableOnline: v })} />
                <span className="text-[0.8125rem] font-medium">{t.services.bookableOnline}</span>
              </label>
            </div>
            {/*
              When it can be booked (0129), optional: a consultation from 10 to
              12 only, not all the clinic's hours (Yamen, 2026-12-03). A line
              saying how it stands, and the form behind a button.
            */}
            <div className="grid grid-cols-1 gap-3 rounded-ctl border border-line p-3" data-service-times-block>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                <div className="min-w-0 flex-1 basis-48">
                  <div className="text-[0.8125rem] font-semibold text-ink-900">{t.services.timesTitle}</div>
                  {(() => {
                    const r = timesFromDraft(draft.times);
                    const text = "times" in r && isTimed(r.times) ? timesText(r.times) : "";
                    return (
                      <div className={`mt-0.5 flex items-start gap-1.5 text-[0.8125rem] tnum ${text ? "font-medium text-brand-700" : "text-ink-500"}`} data-service-times-summary>
                        <CalendarClock className="mt-[3px] h-3.5 w-3.5 shrink-0" aria-hidden />
                        <span className="min-w-0 break-words">{text || t.bookingSettings.timesAny}</span>
                      </div>
                    );
                  })()}
                </div>
                {!timesOpen && (
                  <Button variant="outline" size="sm" onClick={() => setTimesOpen(true)} data-service-times-open>
                    {isTimed({ hours: draft.times.mode === "set" ? draft.times.hours : null, from: draft.times.from || null, until: draft.times.until || null })
                      ? t.common.edit
                      : t.bookingSettings.timesSet}
                  </Button>
                )}
              </div>
              {timesOpen && (
                <ServiceTimesFields
                  value={draft.times}
                  onChange={(times) => (setDraft({ ...draft, times }), setTimesError(""))}
                  error={timesError}
                />
              )}
              <p className="text-xs text-ink-500">{t.services.timesHint}</p>
            </div>
            <div className="grid grid-cols-1 gap-4">
              {/*
                Where it happens. An online meeting has no address to give, so the
                booking page shows the host's join link instead of the map and the
                phone number — see migration 0041.
              */}
              <Field label={t.services.locationKind}>
                <Select
                  value={draft.locationKind}
                  onChange={(e) =>
                    setDraft({ ...draft, locationKind: e.target.value as Draft["locationKind"] })
                  }
                >
                  <option value="in_person">{t.services.inPerson}</option>
                  <option value="online">{t.services.online}</option>
                </Select>
              </Field>
              {draft.locationKind === "online" && (
                <p className="text-[0.8125rem] text-ink-500">{t.services.onlineHint}</p>
              )}
            </div>
            {doctors.length > 0 && (
              <Field label={t.services.doctors}>
                <div className="flex flex-wrap gap-2">
                  {doctors.map((d) => {
                    const on = draft.doctorIds.includes(d.id);
                    return (
                      <button
                        key={d.id}
                        onClick={() =>
                          setDraft({
                            ...draft,
                            doctorIds: on
                              ? draft.doctorIds.filter((x) => x !== d.id)
                              : [...draft.doctorIds, d.id],
                          })
                        }
                        className={`rounded-full border px-3 py-1.5 text-[0.8125rem] font-medium transition-colors ${
                          on
                            ? "border-brand-500 bg-brand-50 text-brand-800"
                            : "border-line-strong text-ink-500 hover:bg-sunken"
                        }`}
                      >
                        {d.name}
                      </button>
                    );
                  })}
                </div>
              </Field>
            )}
            <div className="flex justify-end gap-2">
              <Button variant="outline" onClick={() => setDraft(null)}>
                {t.common.cancel}
              </Button>
              <Button onClick={save} loading={pending} disabled={!draft.name.trim()}>
                {t.common.save}
              </Button>
            </div>
          </div>
        )}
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
            await deleteServiceAction(slug, deleteId);
            setDeleteId(null);
          }
        }}
      />

      <Modal
        open={!!sectionDraft}
        onClose={() => setSectionDraft(null)}
        title={sectionDraft?.id ? t.common.edit : t.sections.addSection}
      >
        {sectionDraft && (
          <div className="grid gap-4">
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label={t.sections.name} required>
                <Input
                  value={sectionDraft.name}
                  onChange={(e) => setSectionDraft({ ...sectionDraft, name: e.target.value })}
                />
              </Field>
              <Field label={t.sections.nameAr}>
                <Input
                  dir="rtl"
                  value={sectionDraft.nameAr}
                  onChange={(e) => setSectionDraft({ ...sectionDraft, nameAr: e.target.value })}
                />
              </Field>
            </div>
            <Field label={t.sections.color}>
              <input
                type="color"
                value={sectionDraft.color}
                onChange={(e) => setSectionDraft({ ...sectionDraft, color: e.target.value })}
                className="h-9 w-14 cursor-pointer rounded-md border border-line-strong"
              />
            </Field>
            {/*
              Hiding, not deleting. A section switched off disappears from every
              picker and from the booking page, and its services fall back to
              the unfiled group rather than vanishing with it — the same thing
              deleting does, except this is reversible and keeps the filing.
            */}
            <label className="flex items-center gap-2.5">
              <Toggle
                checked={sectionDraft.active}
                onChange={(v) => setSectionDraft({ ...sectionDraft, active: v })}
              />
              <span className="text-[0.8125rem] font-medium">
                {sectionDraft.active ? t.sections.shown : t.sections.hidden}
              </span>
            </label>
            <div className="flex justify-end gap-2">
              <Button variant="outline" onClick={() => setSectionDraft(null)}>
                {t.common.cancel}
              </Button>
              <Button onClick={saveSection} loading={pending} disabled={!sectionDraft.name.trim()}>
                {t.common.save}
              </Button>
            </div>
          </div>
        )}
      </Modal>

      <ConfirmDialog
        open={!!deleteSectionId}
        onClose={() => setDeleteSectionId(null)}
        title={t.common.confirmDeleteTitle}
        /* Says what happens to the services, because "delete" over a row that
           reads "6 services" looks like it takes them with it. It does not. */
        body={t.sections.confirmDeleteBody}
        confirmLabel={t.common.delete}
        cancelLabel={t.common.cancel}
        onConfirm={async () => {
          if (deleteSectionId) {
            await deleteSectionAction(slug, deleteSectionId);
            setDeleteSectionId(null);
          }
        }}
      />
    </>
  );
}
