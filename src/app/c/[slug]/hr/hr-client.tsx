"use client";

import { useMemo, useState, useTransition } from "react";
import Link from "next/link";
import { DateTime } from "luxon";
import { useI18n } from "@/lib/i18n/client";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Field, Input, Toggle } from "@/components/ui/input";
import { Modal } from "@/components/ui/modal";
import { useToast } from "@/components/ui/toast";
import { WeeklyHoursEditor } from "@/components/weekly-hours-editor";
import type { WeeklyHours } from "@/lib/hours";
import { rangesText, usualRanges, type Coverage, type DayCell, type Range, type RotaPerson } from "@/lib/rota";
import { copyLastWeekAction, saveRotaDayAction, saveUsualWeekAction } from "./actions";
import { ChevronLeft, ChevronRight, Copy, PhoneCall, Plus, TriangleAlert, X } from "lucide-react";

export type OnCallNow = { memberId: string; name: string; until: string };

type Props = {
  slug: string;
  tz: string;
  today: string;
  days: string[];
  team: boolean;
  meId: string | null;
  people: RotaPerson[];
  cells: Record<string, DayCell[]>;
  clinicHours: WeeklyHours;
  coverage: Coverage[] | null;
  onCallNow: OnCallNow[];
};

const lx = (locale: string) => (locale === "ar" ? "ar-JO-u-nu-latn" : "en-GB");

export function HrClient(props: Props) {
  const { slug, tz, today, days, team, people, cells, coverage, onCallNow } = props;
  const { t, locale } = useI18n();
  const T = t.hr;
  const { toast } = useToast();
  const [copying, startCopy] = useTransition();
  const [editing, setEditing] = useState<{ person: RotaPerson; cell: DayCell } | null>(null);
  const [weekOf, setWeekOf] = useState<RotaPerson | null>(null);
  const [pickedDay, setPickedDay] = useState(() => (days.includes(today) ? today : days[0]));

  const start = DateTime.fromISO(days[0], { zone: tz }).setLocale(lx(locale));
  const end = DateTime.fromISO(days[6], { zone: tz }).setLocale(lx(locale));
  const weekHref = (d: DateTime) => `/c/${slug}/hr?w=${d.toISODate()}`;
  const isThisWeek = days.includes(today);
  const dayName = (d: string, fmt: string) => DateTime.fromISO(d, { zone: tz }).setLocale(lx(locale)).toFormat(fmt);
  const roleOf = (p: RotaPerson) => p.title || (t.staff.roles as Record<string, string>)[p.role];
  const canEdit = (d: string) => team && d >= today;

  const copy = () =>
    startCopy(async () => {
      const r = await copyLastWeekAction(slug, days[0]);
      if (r.error) return toast(t.common.genericError, "error");
      toast(r.copied ? T.copied.replace("{n}", String(r.copied)) : T.nothingToCopy);
    });

  const open = (person: RotaPerson, cell: DayCell) => {
    if (canEdit(cell.date)) setEditing({ person, cell });
  };

  return (
    <div className="grid grid-cols-1 gap-4" data-hr>
      {/* The week: back, this week, forward. */}
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex items-center gap-1">
          <Link
            href={weekHref(start.minus({ days: 7 }))}
            aria-label={T.prevWeek}
            className="grid h-10 w-10 place-items-center rounded-ctl border border-line bg-surface text-ink-700 hover:bg-sunken"
            data-hr-prev
          >
            <ChevronLeft className="h-4 w-4 rtl:rotate-180" />
          </Link>
          <Link
            href={weekHref(start.plus({ days: 7 }))}
            aria-label={T.nextWeek}
            className="grid h-10 w-10 place-items-center rounded-ctl border border-line bg-surface text-ink-700 hover:bg-sunken"
            data-hr-next
          >
            <ChevronRight className="h-4 w-4 rtl:rotate-180" />
          </Link>
        </div>
        <div className="text-sm font-semibold text-ink-900 tnum" data-hr-week={days[0]}>
          <bdi>
            {start.toFormat("d LLL")} – {end.toFormat("d LLL yyyy")}
          </bdi>
        </div>
        {!isThisWeek && (
          <Link href={`/c/${slug}/hr`} className="text-[0.8125rem] font-medium text-brand-700 hover:underline">
            {T.thisWeek}
          </Link>
        )}
        {team && (
          <Button variant="outline" size="sm" className="ms-auto" onClick={copy} loading={copying} data-hr-copy>
            <Copy className="h-4 w-4" />
            {T.copyWeek}
          </Button>
        )}
      </div>

      {team && onCallNow.length > 0 && (
        <Card>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3" data-hr-oncall-now>
            <span className="flex items-center gap-2 text-[0.8125rem] font-semibold text-ink-900">
              <PhoneCall className="h-4 w-4 text-brand-700" />
              {T.onCallNow}
            </span>
            {onCallNow.map((o) => (
              <span key={o.memberId} className="text-sm text-ink-700">
                {o.name} <span className="text-ink-500 tnum">· {T.onCallUntil.replace("{time}", o.until)}</span>
              </span>
            ))}
          </div>
        </Card>
      )}

      {people.length === 0 ? (
        <Card>
          <p className="p-5 text-sm text-ink-500">{T.noStaff}</p>
        </Card>
      ) : !team ? (
        <MyWeek {...props} dayName={dayName} />
      ) : (
        <div className="@container">
          {/* Wide: everybody × seven days. */}
          <Card className="hidden @4xl:block">
            <div className="overflow-x-auto">
              <div className="grid min-w-[56rem] grid-cols-[minmax(9rem,1.3fr)_repeat(7,minmax(0,1fr))]" data-hr-grid>
                <div className="border-b border-line px-3 py-2" />
                {days.map((d, i) => (
                  <div
                    key={d}
                    className={`border-b border-s border-line px-2 py-2 ${d === today ? "bg-brand-50/60 dark:bg-white/5" : ""}`}
                    data-hr-coverage={d}
                  >
                    <div className="text-[0.75rem] font-semibold text-ink-900">{dayName(d, "ccc d")}</div>
                    {coverage && <CoverageLine c={coverage[i]} />}
                  </div>
                ))}
                {people.map((p) => (
                  <Row key={p.id}>
                    <button
                      type="button"
                      onClick={() => setWeekOf(p)}
                      className="min-w-0 border-b border-line px-3 py-2 text-start hover:bg-sunken"
                      data-hr-person={p.id}
                    >
                      <div className="truncate text-[0.8125rem] font-semibold text-ink-900">
                        {p.name}
                        {p.id === props.meId && <span className="ms-1 font-normal text-ink-500">({T.you})</span>}
                      </div>
                      <div className="truncate text-[0.75rem] text-ink-500">{roleOf(p)}</div>
                    </button>
                    {cells[p.id].map((cell) => (
                      <button
                        key={cell.date}
                        type="button"
                        disabled={!canEdit(cell.date)}
                        onClick={() => open(p, cell)}
                        className={`min-h-[3.25rem] border-b border-s border-line px-2 py-1.5 text-start enabled:hover:bg-sunken disabled:cursor-default ${
                          cell.date === today ? "bg-brand-50/60 dark:bg-white/5" : ""
                        }`}
                        data-hr-cell={`${p.id}:${cell.date}`}
                        data-state={cell.state}
                      >
                        <CellView cell={cell} />
                      </button>
                    ))}
                  </Row>
                ))}
              </div>
            </div>
          </Card>

          {/* Narrow: one day at a time. */}
          <div className="grid grid-cols-1 gap-3 @4xl:hidden">
            <div className="-mx-1 flex gap-1.5 overflow-x-auto px-1 pb-1" role="tablist">
              {days.map((d) => (
                <button
                  key={d}
                  type="button"
                  role="tab"
                  aria-selected={pickedDay === d}
                  onClick={() => setPickedDay(d)}
                  className={`flex h-12 min-w-[3.25rem] shrink-0 flex-col items-center justify-center rounded-ctl border px-2 text-[0.75rem] ${
                    pickedDay === d ? "border-brand-700 bg-brand-700 text-white" : "border-line bg-surface text-ink-700"
                  }`}
                  data-hr-day-tab={d}
                >
                  <span className="font-semibold">{dayName(d, "ccc")}</span>
                  <span className="tnum">{dayName(d, "d")}</span>
                </button>
              ))}
            </div>
            <Card>
              {coverage && (
                <div className="border-b border-line px-4 py-2.5">
                  <CoverageLine c={coverage[days.indexOf(pickedDay)]} />
                </div>
              )}
              <ul className="divide-y divide-line">
                {people.map((p) => {
                  const cell = cells[p.id][days.indexOf(pickedDay)];
                  return (
                    <li key={p.id} className="flex items-stretch">
                      <button
                        type="button"
                        onClick={() => setWeekOf(p)}
                        className="min-w-0 flex-1 px-4 py-2.5 text-start hover:bg-sunken"
                      >
                        <div className="truncate text-sm font-semibold text-ink-900">{p.name}</div>
                        <div className="truncate text-[0.75rem] text-ink-500">{roleOf(p)}</div>
                      </button>
                      <button
                        type="button"
                        disabled={!canEdit(cell.date)}
                        onClick={() => open(p, cell)}
                        className="w-[45%] max-w-[13rem] shrink-0 border-s border-line px-3 py-2 text-start enabled:hover:bg-sunken"
                        data-hr-cell-narrow={`${p.id}:${cell.date}`}
                      >
                        <CellView cell={cell} />
                      </button>
                    </li>
                  );
                })}
              </ul>
            </Card>
          </div>
        </div>
      )}

      {editing && (
        <DaySheet
          key={`${editing.person.id}:${editing.cell.date}`}
          slug={slug}
          tz={tz}
          person={editing.person}
          cell={editing.cell}
          clinicHours={props.clinicHours}
          onClose={() => setEditing(null)}
        />
      )}
      {weekOf && (
        <WeekSheet key={weekOf.id} slug={slug} person={weekOf} clinicHours={props.clinicHours} canEdit={team} onClose={() => setWeekOf(null)} />
      )}
    </div>
  );
}

/** A grid row is its cells; `contents` keeps them in the parent grid. */
function Row({ children }: { children: React.ReactNode }) {
  return <div className="contents">{children}</div>;
}

function CoverageLine({ c }: { c: Coverage }) {
  const { t } = useI18n();
  const T = t.hr;
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[0.75rem]">
      <span className="text-ink-500 tnum">{c.bookings ? T.bookings.replace("{n}", String(c.bookings)) : T.noBookings}</span>
      {c.uncovered > 0 && (
        <span className="flex items-center gap-1 font-medium text-danger tnum" title={T.uncoveredHint} data-hr-uncovered={c.uncovered}>
          <TriangleAlert className="h-3.5 w-3.5" />
          {T.uncovered.replace("{n}", String(c.uncovered))}
        </span>
      )}
    </div>
  );
}

function CellView({ cell }: { cell: DayCell }) {
  const { t } = useI18n();
  const T = t.hr;
  const word: Record<Exclude<DayCell["state"], "work">, string> = {
    off: T.off,
    away: T.away,
    closed: T.closed,
    none: "—",
  };
  return (
    <div className="grid min-w-0 gap-0.5 text-[0.75rem] leading-snug">
      {cell.state === "work" ? (
        cell.ranges.map(([a, b]) => (
          <span key={a} className="font-medium text-ink-900 tnum">
            <bdi>{rangesText([[a, b]])}</bdi>
          </span>
        ))
      ) : (
        <span
          className={cell.state === "away" ? "font-medium text-warning" : "text-ink-400"}
          title={cell.state === "none" ? T.notSet : undefined}
        >
          {word[cell.state]}
        </span>
      )}
      {cell.onCall && (
        <span className="flex items-center gap-1 text-brand-700 tnum">
          <PhoneCall className="h-3 w-3 shrink-0" />
          <bdi className="truncate">{rangesText(cell.onCall)}</bdi>
        </span>
      )}
      {cell.changed && (
        <span className="flex items-center gap-1 text-ink-500" title={T.changed}>
          <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-brand-700" aria-hidden />
          <span className="truncate">{cell.note || T.changed}</span>
        </span>
      )}
    </div>
  );
}

/** A member's own week, read-only. */
function MyWeek({ days, today, people, cells, dayName }: Props & { dayName: (d: string, fmt: string) => string }) {
  const { t } = useI18n();
  const me = people[0];
  const mine = cells[me.id];
  const nothing = mine.every((c) => c.state === "none");
  return (
    <Card>
      {nothing && <p className="border-b border-line px-4 py-3 text-sm text-ink-500">{t.hr.emptyMy}</p>}
      <ul className="divide-y divide-line" data-hr-mine>
        {days.map((d, i) => (
          <li
            key={d}
            className={`flex items-start justify-between gap-3 px-4 py-3 ${d === today ? "bg-brand-50/60 dark:bg-white/5" : ""}`}
            data-hr-my-day={d}
            data-state={mine[i].state}
          >
            <div className="text-sm font-semibold text-ink-900">
              {dayName(d, "cccc d LLL")}
              {d === today && <span className="ms-2 text-[0.75rem] font-medium text-brand-700">{t.hr.today}</span>}
            </div>
            <div className="max-w-[60%] text-end">
              <CellView cell={mine[i]} />
            </div>
          </li>
        ))}
      </ul>
    </Card>
  );
}

function RangesEditor({ value, onChange }: { value: Range[]; onChange: (v: Range[]) => void }) {
  const { t } = useI18n();
  return (
    <div className="grid grid-cols-1 gap-2">
      {value.map(([a, b], i) => (
        <div key={i} className="flex flex-wrap items-center gap-1.5">
          <input
            type="time"
            value={a}
            onChange={(e) => onChange(value.map((r, j) => (j === i ? [e.target.value, r[1]] : r)))}
            className="h-10 rounded-ctl border border-line bg-surface px-2 text-sm tnum"
            data-hr-from={i}
          />
          <span className="text-ink-400">–</span>
          <input
            type="time"
            value={b === "23:59" ? "23:59" : b}
            onChange={(e) => onChange(value.map((r, j) => (j === i ? [r[0], e.target.value] : r)))}
            className="h-10 rounded-ctl border border-line bg-surface px-2 text-sm tnum"
            data-hr-to={i}
          />
          {value.length > 1 && (
            <button
              type="button"
              aria-label={t.timeOff.remove}
              onClick={() => onChange(value.filter((_, j) => j !== i))}
              className="grid h-10 w-10 place-items-center rounded-ctl text-ink-500 hover:bg-sunken"
            >
              <X className="h-4 w-4" />
            </button>
          )}
        </div>
      ))}
      {value.length < 6 && (
        <button
          type="button"
          onClick={() => onChange([...value, value.length ? ["17:00", "21:00"] : ["09:00", "17:00"]])}
          className="flex h-10 w-fit items-center gap-1.5 rounded-ctl px-2 text-[0.8125rem] font-medium text-brand-700 hover:bg-sunken"
          data-hr-add-range
        >
          <Plus className="h-4 w-4" />
          {t.hours.addRange}
        </button>
      )}
    </div>
  );
}

function DaySheet({
  slug,
  tz,
  person,
  cell,
  clinicHours,
  onClose,
}: {
  slug: string;
  tz: string;
  person: RotaPerson;
  cell: DayCell;
  clinicHours: WeeklyHours;
  onClose: () => void;
}) {
  const { t, locale } = useI18n();
  const T = t.hr;
  const { toast } = useToast();
  const [saving, start] = useTransition();
  const day = DateTime.fromISO(cell.date, { zone: tz });
  const usual = useMemo(() => usualRanges(person, clinicHours, day), [person, clinicHours, day]);
  const [mode, setMode] = useState<"usual" | "work" | "off">(cell.changed ? (cell.state === "off" ? "off" : "work") : "usual");
  const [ranges, setRanges] = useState<Range[]>(
    cell.changed && cell.state === "work" ? cell.ranges : usual && usual.length ? usual : [["09:00", "17:00"]]
  );
  const [onCallOn, setOnCallOn] = useState(!!cell.onCall);
  const [onCall, setOnCall] = useState<Range[]>(cell.onCall ?? [["21:00", "23:59"]]);
  const [note, setNote] = useState(cell.note);

  const usualText = usual === null ? T.notSet : usual.length ? rangesText(usual) : T.off;
  const save = () =>
    start(async () => {
      const r = await saveRotaDayAction(slug, {
        memberId: person.id,
        date: cell.date,
        hours: mode,
        ranges: mode === "work" ? ranges : [],
        onCall: onCallOn ? onCall : null,
        note,
      });
      if (r.error) {
        toast(r.error === "invalid_hours" ? t.hours.invalid : r.error === "past" ? T.past : t.common.genericError, "error");
        return;
      }
      toast(T.saved);
      if (r.clashes) toast(T.clashes.replace("{n}", String(r.clashes)), "error");
      onClose();
    });

  const choice = (value: typeof mode, label: string, sub?: string) => (
    <button
      type="button"
      onClick={() => setMode(value)}
      aria-pressed={mode === value}
      className={`flex min-h-[2.75rem] flex-col justify-center rounded-ctl border px-3 py-2 text-start ${
        mode === value ? "border-brand-700 bg-brand-50 dark:bg-white/10" : "border-line bg-surface hover:bg-sunken"
      }`}
      data-hr-mode={value}
    >
      <span className="text-sm font-semibold text-ink-900">{label}</span>
      {sub && <span className="text-[0.75rem] text-ink-500 tnum">{sub}</span>}
    </button>
  );

  return (
    <Modal
      open
      onClose={onClose}
      title={`${person.name} · ${day.setLocale(lx(locale)).toFormat("cccc d LLL")}`}
      footer={
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose}>
            {t.common.cancel}
          </Button>
          <Button onClick={save} loading={saving} data-hr-save>
            {t.common.save}
          </Button>
        </div>
      }
    >
      <div className="grid grid-cols-1 gap-4" data-hr-day-sheet>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
          {choice("usual", T.dayUsual, usualText)}
          {choice("work", T.dayDifferent)}
          {choice("off", T.dayOff)}
        </div>
        {mode === "work" && <RangesEditor value={ranges} onChange={setRanges} />}
        {person.role === "doctor" && mode !== "usual" && <p className="text-[0.75rem] text-ink-500">{T.doctorBookable}</p>}

        <div className="rounded-ctl border border-line p-3">
          <label className="flex items-center gap-2.5">
            <Toggle checked={onCallOn} onChange={setOnCallOn} />
            <span className="text-[0.8125rem] font-medium">{T.onCallToggle}</span>
          </label>
          {onCallOn && (
            <div className="mt-3 grid grid-cols-1 gap-2">
              <RangesEditor value={onCall} onChange={setOnCall} />
              <button
                type="button"
                onClick={() => setOnCall([["00:00", "23:59"]])}
                className="w-fit text-[0.8125rem] font-medium text-brand-700 hover:underline"
              >
                {T.allDay}
              </button>
            </div>
          )}
        </div>

        <Field label={T.note}>
          <Input value={note} maxLength={120} placeholder={T.notePlaceholder} onChange={(e) => setNote(e.target.value)} data-hr-note />
        </Field>
      </div>
    </Modal>
  );
}

const STARTER: WeeklyHours = {
  sun: [["09:00", "17:00"]],
  mon: [["09:00", "17:00"]],
  tue: [["09:00", "17:00"]],
  wed: [["09:00", "17:00"]],
  thu: [["09:00", "17:00"]],
  fri: [],
  sat: [],
};

function WeekSheet({
  slug,
  person,
  clinicHours,
  canEdit,
  onClose,
}: {
  slug: string;
  person: RotaPerson;
  clinicHours: WeeklyHours;
  canEdit: boolean;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const T = t.hr;
  const { toast } = useToast();
  const [saving, start] = useTransition();
  const [own, setOwn] = useState(!!person.usual);
  const [week, setWeek] = useState<WeeklyHours>(person.usual ?? (Object.keys(clinicHours).length ? clinicHours : STARTER));
  const doctor = person.role === "doctor";

  const save = () =>
    start(async () => {
      const r = await saveUsualWeekAction(slug, person.id, own ? week : null);
      if (r.error) return toast(r.error === "invalid_hours" ? t.hours.invalid : t.common.genericError, "error");
      toast(T.weekSaved);
      onClose();
    });

  return (
    <Modal
      open
      wide
      onClose={onClose}
      title={T.weekTitle.replace("{name}", person.name)}
      footer={
        canEdit ? (
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={onClose}>
              {t.common.cancel}
            </Button>
            <Button onClick={save} loading={saving} data-hr-week-save>
              {t.common.save}
            </Button>
          </div>
        ) : undefined
      }
    >
      <div className="grid grid-cols-1 gap-3" data-hr-week-sheet>
        <label className="flex items-center gap-2.5">
          <Toggle checked={own} onChange={setOwn} disabled={!canEdit} />
          <span className="text-[0.8125rem] font-medium">{own ? T.ownHours : doctor ? T.useClinicHours : T.noHours}</span>
        </label>
        {own && <WeeklyHoursEditor value={week} onChange={setWeek} disabled={!canEdit} />}
        {doctor && <p className="text-[0.75rem] text-ink-500">{T.doctorBookable}</p>}
      </div>
    </Modal>
  );
}
