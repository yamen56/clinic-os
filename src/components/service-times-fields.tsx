"use client";

/*
  When a service can be booked (0129): whenever the clinic is open, or only at
  set days and hours — a consultation from 10 to 12 — and, either way, between
  an optional first and last day.

  One form, in the two places a clinic looks for it: the service itself
  (Settings → Services) and the Service times card beside the booking links.
  The booking page keeps to it; reception is warned outside it and may still
  book (the desk knows the exceptions).
*/

import { useId, useState } from "react";
import { CalendarDays } from "lucide-react";
import { WeeklyHoursEditor } from "@/components/weekly-hours-editor";
import { Field, Input } from "@/components/ui/input";
import { HintToggle, useFoldedHints } from "@/components/ui/hints";
import { useI18n } from "@/lib/i18n/client";
import { DAY_KEYS, type WeeklyHours } from "@/lib/hours";
import type { OnlineTimes } from "@/lib/online-times";

export type TimesDraft = { mode: "any" | "set"; hours: WeeklyHours; from: string; until: string };

/** The form's starting point: set times start from the clinic's own week, to be cut down rather than typed out. */
export function timesDraft(initial: OnlineTimes, clinicHours: WeeklyHours): TimesDraft {
  return {
    mode: initial.hours ? "set" : "any",
    hours: Object.fromEntries(DAY_KEYS.map((d) => [d, (initial.hours ?? clinicHours)[d] ?? []])),
    from: initial.from ?? "",
    until: initial.until ?? "",
  };
}

/** What the form says, or why it cannot be saved. */
export function timesFromDraft(d: TimesDraft): { times: OnlineTimes } | { error: "need_day" | "dates_order" } {
  if (d.mode === "set" && !DAY_KEYS.some((k) => (d.hours[k] ?? []).length)) return { error: "need_day" };
  if (d.from && d.until && d.from > d.until) return { error: "dates_order" };
  return { times: { hours: d.mode === "set" ? d.hours : null, from: d.from || null, until: d.until || null } };
}

export function ServiceTimesFields({
  value,
  onChange,
  error,
}: {
  value: TimesDraft;
  onChange: (v: TimesDraft) => void;
  /** Why the last save was refused, said under the form. */
  error?: string;
}) {
  const { t } = useI18n();
  const tb = t.bookingSettings;
  const options = [
    { mode: "any" as const, label: tb.timesAnyChoice, hint: tb.timesAnyChoiceHint },
    { mode: "set" as const, label: tb.timesSetChoice, hint: tb.timesSetChoiceHint },
  ];
  return (
    <div className="grid grid-cols-1 gap-4" data-service-times-editor>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2" role="radiogroup" aria-label={tb.timesTitle}>
        {options.map((o) => {
          const on = value.mode === o.mode;
          return (
            <button
              key={o.mode}
              type="button"
              role="radio"
              aria-checked={on}
              onClick={() => onChange({ ...value, mode: o.mode })}
              className={`flex items-start gap-3 rounded-lg border px-3.5 py-3 text-start transition-colors ${
                on ? "border-brand-600 bg-brand-50" : "border-line hover:bg-sunken"
              }`}
              data-choice={o.mode}
            >
              <span
                className={`mt-0.5 grid h-4 w-4 shrink-0 place-items-center rounded-full border-2 ${on ? "border-brand-600" : "border-line-strong"}`}
                aria-hidden
              >
                {on && <span className="h-2 w-2 rounded-full bg-brand-600" />}
              </span>
              <span className="min-w-0">
                <span className="block text-sm font-medium text-ink-900">{o.label}</span>
                <span className="mt-0.5 block text-[0.8125rem] text-ink-500">{o.hint}</span>
              </span>
            </button>
          );
        })}
      </div>
      {value.mode === "set" && (
        <div className="grid grid-cols-1 gap-2" data-service-times-week>
          <WeeklyHoursEditor value={value.hours} onChange={(hours) => onChange({ ...value, hours })} />
          <p className="text-xs text-ink-500">{tb.timesOuterHint}</p>
        </div>
      )}
      <DatesHeading title={tb.timesDates} hint={tb.timesDatesHint} />
      <div className="-mt-2 grid grid-cols-1 gap-4 sm:grid-cols-2">
        <Field label={tb.timesFirstDay} hint={t.common.optional}>
          <Input
            type="date"
            dir="ltr"
            value={value.from}
            max={value.until || undefined}
            onChange={(e) => onChange({ ...value, from: e.target.value })}
            data-service-times-from
          />
        </Field>
        <Field label={tb.timesLastDay} hint={t.common.optional}>
          <Input
            type="date"
            dir="ltr"
            value={value.until}
            min={value.from || undefined}
            onChange={(e) => onChange({ ...value, until: e.target.value })}
            data-service-times-until
          />
        </Field>
      </div>
      {error && (
        <p className="text-[0.8125rem] font-medium text-danger" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

/** "Dates", and why one would set them — behind the "?" inside Settings, like every hint there. */
function DatesHeading({ title, hint }: { title: string; hint: string }) {
  const folded = useFoldedHints();
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <div>
      <h3 className="flex items-center gap-2 text-[0.875rem] font-semibold text-ink-900">
        <CalendarDays className="h-4 w-4 shrink-0 text-ink-500" aria-hidden />
        <span className="min-w-0">{title}</span>
        {folded && <HintToggle open={open} onToggle={() => setOpen((o) => !o)} controls={id} />}
      </h3>
      <p id={id} hidden={folded && !open} className="mt-1 text-xs text-ink-500">
        {hint}
      </p>
    </div>
  );
}
