"use client";

import { useState, useTransition } from "react";
import Link from "next/link";
import { DateTime } from "luxon";
import { Camera, Check, ChevronLeft, ChevronRight, Lock, LockOpen, LogIn, LogOut, Plus, X } from "lucide-react";
import { useI18n } from "@/lib/i18n/client";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge, statusColors, type StatusKey } from "@/components/ui/badge";
import { Field, Input, Textarea } from "@/components/ui/input";
import { ConfirmDialog, Modal } from "@/components/ui/modal";
import { useToast } from "@/components/ui/toast";
import { rangesText, type RotaRole } from "@/lib/rota";
import { hm, type DayFlag, type DayStatus, type DaySummary, type MonthTotals, type Punch } from "@/lib/attendance/day";
import { GOOD_REASONS, type Reason } from "@/lib/attendance/evidence";
import { askFixAction, decideFixAction, lockMonthAction, markAction } from "./actions";

/*
  Attendance screens (HR step 2, 2026-12-05): the team's day, a person's month,
  and the two sheets that put a day right — asking for it, or doing it.
*/

const lx = (locale: string) => (locale === "ar" ? "ar-JO-u-nu-latn" : "en-GB");

function useFmt(tz: string) {
  const { locale } = useI18n();
  return {
    time: (iso: string) => DateTime.fromISO(iso).setZone(tz).setLocale(lx(locale)).toFormat("HH:mm"),
    date: (iso: string, fmt: string) => DateTime.fromISO(iso, { zone: tz }).setZone(tz).setLocale(lx(locale)).toFormat(fmt),
  };
}

type ErrKey = "locked" | "own" | "decided" | "invalid" | "off";

function useErr() {
  const { t } = useI18n();
  const { toast } = useToast();
  return (e: string | undefined) => {
    const known = t.attendance.errors as Record<ErrKey, string>;
    toast(e && e in known ? known[e as ErrKey] : t.common.genericError, "error");
  };
}

const STATUS_BADGE: Record<DayStatus, StatusKey> = {
  upcoming: "neutral",
  off: "neutral",
  not_in: "late",
  working: "ok",
  done: "completed",
  absent: "danger",
  no_out: "late",
};

const CONF_DOT: Record<Punch["confidence"], StatusKey> = { verified: "ok", likely: "brand", check: "late" };

/** The photo safeguard's picture of a clock-in, for whoever runs the team. */
function PhotoLink({ href }: { href: string }) {
  const { t } = useI18n();
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener"
      aria-label={t.attendance.viewPhoto}
      title={t.attendance.viewPhoto}
      className="grid h-7 w-7 shrink-0 place-items-center rounded-full border border-line text-ink-500 hover:bg-sunken hover:text-ink-900"
      data-punch-photo
    >
      <Camera className="h-3.5 w-3.5" />
    </a>
  );
}

const photoHref = (slug: string, punchId: string) => `/api/c/${slug}/attendance/photo/${punchId}`;

export function PunchChip({ p, tz, slug }: { p: Punch; tz: string; /** Set where the viewer may see the photo. */ slug?: string }) {
  const { t } = useI18n();
  const { time } = useFmt(tz);
  const doubtful = p.confidence === "check" && !p.accepted && !p.voided;
  const label = `${t.attendance.punchKind[p.kind]} ${time(p.at)} · ${p.way === "fix" ? t.attendance.ways.fix : t.attendance.conf[p.accepted ? "verified" : p.confidence]}`;
  const Icon = p.kind === "in" ? LogIn : LogOut;
  const chip = (
    <span
      title={label}
      aria-label={label}
      data-punch={p.id}
      data-punch-conf={p.voided ? "void" : p.accepted ? "accepted" : p.confidence}
      className={`inline-flex h-7 items-center gap-1 rounded-full border px-2 text-[0.8125rem] tnum ${
        p.voided ? "border-line text-ink-400 line-through" : doubtful ? "border-warning/50 text-ink-900" : "border-line text-ink-900"
      }`}
    >
      <Icon className="h-3.5 w-3.5 shrink-0 text-ink-500 rtl:-scale-x-100" aria-hidden />
      <bdi>{time(p.at)}</bdi>
      {!p.voided && (
        <span
          className="h-1.5 w-1.5 shrink-0 rounded-full"
          style={{ background: statusColors[p.way === "fix" || p.accepted ? "ok" : CONF_DOT[p.confidence]].fg }}
        />
      )}
    </span>
  );
  return slug && p.photo ? (
    <span className="inline-flex items-center gap-1">
      {chip}
      <PhotoLink href={photoHref(slug, p.id)} />
    </span>
  ) : (
    chip
  );
}

export function FlagChips({ day }: { day: DaySummary }) {
  const { t } = useI18n();
  const F = t.attendance.flags;
  const text = (f: DayFlag) =>
    f === "late" ? F.late.replace("{n}", hm(day.lateMin)) : f === "early" ? F.early.replace("{n}", hm(day.earlyMin)) : f === "over" ? F.over.replace("{n}", hm(day.overMin)) : F[f];
  // "absent" repeats the status when the whole day was missed.
  const shown = day.flags.filter((f) => !(f === "absent" && day.status === "absent") && !(f === "no_out" && day.status === "no_out"));
  if (!shown.length) return null;
  return (
    <span className="flex flex-wrap gap-1">
      {shown.map((f) => (
        <Badge key={f} status={f === "over" ? "brand" : f === "check" || f === "no_out" || f === "worked_without_clock" ? "late" : "neutral"}>
          <span data-flag={f}>{text(f)}</span>
        </Badge>
      ))}
    </span>
  );
}

function KindSwitch({ value, onChange }: { value: "in" | "out"; onChange: (v: "in" | "out") => void }) {
  const { t } = useI18n();
  return (
    <div role="radiogroup" className="grid grid-cols-2 gap-0.5 rounded-ctl bg-ink-900/5 p-0.5">
      {(["in", "out"] as const).map((k) => (
        <button
          key={k}
          type="button"
          role="radio"
          aria-checked={value === k}
          onClick={() => onChange(k)}
          data-fix-kind={k}
          className={`flex h-9 touch-manipulation items-center justify-center gap-1.5 rounded-md px-2 text-[0.8125rem] font-semibold transition-colors duration-140 ease-out ${
            value === k ? "bg-segment text-ink-900 shadow-card" : "text-ink-500 hover:text-ink-700"
          }`}
        >
          {t.attendance.punchKind[k]}
        </button>
      ))}
    </div>
  );
}

/**
 * Adding a missing clock-in or clock-out: asked for by the person (`ask`) or
 * recorded by whoever runs the team (`mark`). A reason either way.
 */
function AddSheet({
  open,
  onClose,
  slug,
  mode,
  memberId,
  title,
  date: startDate,
  today,
}: {
  open: boolean;
  onClose: () => void;
  slug: string;
  mode: "ask" | "mark";
  memberId: string;
  title: string;
  date: string;
  today: string;
}) {
  const { t } = useI18n();
  const T = t.attendance;
  const { toast } = useToast();
  const err = useErr();
  const [kind, setKind] = useState<"in" | "out">("in");
  const [date, setDate] = useState(startDate);
  const [time, setTime] = useState("09:00");
  const [reason, setReason] = useState("");
  const [busy, start] = useTransition();
  const ok = reason.trim().length >= 2 && /^\d{2}:\d{2}$/.test(time) && date <= today;

  const send = () =>
    start(async () => {
      const r =
        mode === "ask"
          ? await askFixAction(slug, { kind: "add", punchKind: kind, date, time, reason })
          : await markAction(slug, { kind: "add", memberId, punchKind: kind, date, time, reason });
      if (r.error) return err(r.error);
      toast(mode === "ask" ? T.asked : T.saved);
      onClose();
    });

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={title}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            {t.common.cancel}
          </Button>
          <Button onClick={send} loading={busy} disabled={!ok} data-fix-send>
            {mode === "ask" ? T.send : T.save}
          </Button>
        </>
      }
    >
      <div className="grid gap-4" data-fix-sheet={mode}>
        <KindSwitch value={kind} onChange={setKind} />
        <div className="grid grid-cols-2 gap-3">
          <Field label={T.date}>
            <Input type="date" dir="ltr" value={date} max={today} onChange={(e) => setDate(e.target.value)} data-fix-date />
          </Field>
          <Field label={T.time}>
            <Input type="time" dir="ltr" value={time} onChange={(e) => setTime(e.target.value)} data-fix-time />
          </Field>
        </div>
        <Field label={T.reason}>
          <Textarea rows={2} maxLength={300} value={reason} placeholder={T.reasonPlaceholder} onChange={(e) => setReason(e.target.value)} data-fix-reason />
        </Field>
      </div>
    </Modal>
  );
}

/** Asking for one punch not to count. */
function VoidAskSheet({ open, onClose, slug, punch, tz }: { open: boolean; onClose: () => void; slug: string; punch: Punch | null; tz: string }) {
  const { t } = useI18n();
  const T = t.attendance;
  const { toast } = useToast();
  const err = useErr();
  const { time } = useFmt(tz);
  const [reason, setReason] = useState("");
  const [busy, start] = useTransition();
  if (!punch) return null;
  const send = () =>
    start(async () => {
      const r = await askFixAction(slug, { kind: "void", punchId: punch.id, reason });
      if (r.error) return err(r.error);
      toast(T.asked);
      onClose();
    });
  return (
    <ConfirmDialog
      open={open}
      onClose={onClose}
      onConfirm={send}
      loading={busy}
      danger={false}
      title={T.fixVoid}
      body={T.fixLine.void.replace("{kind}", T.punchKind[punch.kind]).replace("{time}", time(punch.at))}
      confirmLabel={T.send}
      cancelLabel={t.common.cancel}
    >
      <Field label={T.reason}>
        <Textarea rows={2} maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)} data-fix-reason />
      </Field>
    </ConfirmDialog>
  );
}

/* ================================================================ board */

export type BoardRow = {
  id: string;
  name: string;
  role: RotaRole;
  title: string | null;
  mustClock: boolean;
  day: DaySummary;
};

export type LookItem =
  | {
      type: "fix";
      id: string;
      memberId: string;
      name: string;
      fixKind: "add" | "void" | "accept";
      punchKind: "in" | "out";
      at: string;
      reason: string;
      own: boolean;
    }
  | {
      type: "punch";
      id: string;
      memberId: string;
      name: string;
      punchKind: "in" | "out";
      at: string;
      reasons: Reason[];
      distanceM: number | null;
      own: boolean;
      photo: boolean;
    };

export function AttendanceBoard({
  slug,
  tz,
  today,
  date,
  rows,
  look,
}: {
  slug: string;
  tz: string;
  today: string;
  date: string;
  rows: BoardRow[];
  look: LookItem[];
}) {
  const { t } = useI18n();
  const T = t.attendance;
  const { toast } = useToast();
  const err = useErr();
  const fmt = useFmt(tz);
  const [items, setItems] = useState(look);
  const [busy, setBusy] = useState<string | null>(null);
  const [marking, setMarking] = useState<BoardRow | null>(null);
  const d = DateTime.fromISO(date, { zone: tz });
  const href = (x: DateTime) => `/c/${slug}/hr/attendance?d=${x.toISODate()}`;

  const decide = async (item: LookItem, yes: boolean) => {
    setBusy(`${item.id}:${yes}`);
    const r =
      item.type === "fix"
        ? await decideFixAction(slug, item.id, yes)
        : await markAction(slug, { kind: yes ? "accept" : "void", punchId: item.id, reason: "" });
    setBusy(null);
    if (r.error) return err(r.error);
    setItems((xs) => xs.filter((x) => x.id !== item.id));
    toast(T.saved);
  };

  const lookLine = (item: LookItem) => {
    const when = `${fmt.date(item.at, "ccc d LLL")} ${fmt.time(item.at)}`;
    if (item.type === "fix") return T.fixLine[item.fixKind].replace("{kind}", T.punchKind[item.punchKind]).replace("{time}", when);
    return `${T.punchKind[item.punchKind]} · ${when}`;
  };

  return (
    <div className="grid gap-4" data-att-board={date}>
      <div className="flex flex-wrap items-center gap-2">
        <Link href={href(d.minus({ days: 1 }))} aria-label={T.prevDay} className="grid h-10 w-10 place-items-center rounded-ctl border border-line bg-surface text-ink-700 hover:bg-sunken" data-att-prev>
          <ChevronLeft className="h-4 w-4 rtl:rotate-180" />
        </Link>
        {date < today ? (
          <Link href={href(d.plus({ days: 1 }))} aria-label={T.nextDay} className="grid h-10 w-10 place-items-center rounded-ctl border border-line bg-surface text-ink-700 hover:bg-sunken" data-att-next>
            <ChevronRight className="h-4 w-4 rtl:rotate-180" />
          </Link>
        ) : (
          <span className="grid h-10 w-10 place-items-center rounded-ctl border border-line text-ink-300">
            <ChevronRight className="h-4 w-4 rtl:rotate-180" />
          </span>
        )}
        <span className="text-sm font-semibold text-ink-900">{fmt.date(date, "cccc d LLLL")}</span>
        {date !== today && (
          <Link href={`/c/${slug}/hr/attendance`} className="text-[0.8125rem] font-medium text-brand-700 hover:underline">
            {T.today}
          </Link>
        )}
      </div>

      {/* What needs a look comes first: the owner sees only this when all is well. */}
      <Card>
        <div className="border-b border-line px-4 py-3 text-sm font-semibold text-ink-900">
          {T.toLook}
          {items.length > 0 && <span className="ms-2 text-ink-500 tnum">{items.length}</span>}
        </div>
        {items.length === 0 ? (
          <p className="px-4 py-3 text-sm text-ink-500" data-att-look-empty>
            {T.toLookEmpty}
          </p>
        ) : (
          <ul className="divide-y divide-line" data-att-look>
            {items.map((item) => (
              <li key={item.id} className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3" data-att-look-item={item.type} data-member={item.memberId}>
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-semibold text-ink-900">{item.name}</div>
                  <div className="text-[0.8125rem] text-ink-700 tnum">{lookLine(item)}</div>
                  <div className="text-[0.8125rem] text-ink-500">
                    {item.type === "fix"
                      ? item.reason
                      : [
                          ...item.reasons.filter((r) => !GOOD_REASONS.has(r)).map((r) => T.reasons[r]),
                          ...(item.distanceM !== null && item.reasons.includes("outside_fence") ? [T.away.replace("{m}", String(item.distanceM))] : []),
                        ].join(" · ")}
                  </div>
                </div>
                {item.type === "punch" && item.photo && <PhotoLink href={photoHref(slug, item.id)} />}
                {!item.own && (
                  <div className="flex gap-2">
                    <Button size="sm" variant="outline" onClick={() => decide(item, false)} loading={busy === `${item.id}:false`} data-att-no>
                      <X className="h-4 w-4" />
                      {item.type === "fix" ? T.reject : T.setAside}
                    </Button>
                    <Button size="sm" onClick={() => decide(item, true)} loading={busy === `${item.id}:true`} data-att-yes>
                      <Check className="h-4 w-4" />
                      {item.type === "fix" ? T.approve : T.accept}
                    </Button>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card>
        {rows.length === 0 ? (
          <p className="p-4 text-sm text-ink-500">{T.nobody}</p>
        ) : (
          <ul className="divide-y divide-line" data-att-rows>
            {rows.map((r) => (
              <li key={r.id} className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3" data-att-row={r.id} data-status={r.day.status}>
                <Link href={`/c/${slug}/hr/attendance/${r.id}?m=${date.slice(0, 7)}`} className="min-w-[10rem] flex-1 hover:underline">
                  <div className="text-sm font-semibold text-ink-900">{r.name}</div>
                  <div className="text-[0.8125rem] text-ink-500 tnum">
                    {r.day.expected.length ? <bdi>{rangesText(r.day.expected)}</bdi> : T.status.off}
                  </div>
                </Link>
                <div className="flex flex-wrap items-center gap-1.5">
                  {r.day.punches.map((p) => (
                    <PunchChip key={p.id} p={p} tz={tz} slug={slug} />
                  ))}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Badge status={STATUS_BADGE[r.day.status]}>
                    <span data-att-status={r.day.status}>{T.status[r.day.status]}</span>
                  </Badge>
                  {r.day.workedMin > 0 && <span className="text-[0.8125rem] text-ink-700 tnum">{hm(r.day.workedMin)}</span>}
                  <FlagChips day={r.day} />
                </div>
                <Button size="sm" variant="ghost" onClick={() => setMarking(r)} aria-label={T.mark} data-att-mark={r.id}>
                  <Plus className="h-4 w-4" />
                </Button>
              </li>
            ))}
          </ul>
        )}
      </Card>

      {marking && (
        <AddSheet
          open
          onClose={() => setMarking(null)}
          slug={slug}
          mode="mark"
          memberId={marking.id}
          title={T.markTitle.replace("{name}", marking.name)}
          date={date}
          today={today}
        />
      )}
    </div>
  );
}

/* ============================================================= timesheet */

export type FixView = {
  id: string;
  kind: "add" | "void" | "accept";
  punchKind: "in" | "out";
  at: string;
  reason: string;
  status: "pending" | "approved" | "rejected";
  askedBy: string | null;
  decidedBy: string | null;
  note: string;
};

const FIX_BADGE: Record<FixView["status"], StatusKey> = { pending: "pending", approved: "ok", rejected: "neutral" };

export function Timesheet({
  slug,
  tz,
  today,
  month,
  monthEnded,
  person,
  days,
  totals,
  fixes,
  locked,
  team,
  own,
  mayDecide,
}: {
  slug: string;
  tz: string;
  today: string;
  month: string;
  monthEnded: boolean;
  person: { id: string; name: string; mustClock: boolean };
  days: DaySummary[];
  totals: MonthTotals;
  fixes: FixView[];
  locked: boolean;
  team: boolean;
  own: boolean;
  mayDecide: boolean;
}) {
  const { t } = useI18n();
  const T = t.attendance;
  const { toast } = useToast();
  const err = useErr();
  const fmt = useFmt(tz);
  const [adding, setAdding] = useState<"ask" | "mark" | null>(null);
  const [voiding, setVoiding] = useState<Punch | null>(null);
  const [confirmLock, setConfirmLock] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const first = DateTime.fromISO(`${month}-01`, { zone: tz });
  const href = (x: DateTime) => `/c/${slug}/hr/attendance/${person.id}?m=${x.toFormat("yyyy-MM")}`;
  const isThisMonth = today.startsWith(month);
  const canFix = !locked;
  const canMark = team && mayDecide && canFix;

  const act = async (key: string, run: () => Promise<{ error?: string }>) => {
    setBusy(key);
    const r = await run();
    setBusy(null);
    if (r.error) return err(r.error);
    toast(T.saved);
  };

  const lock = (yes: boolean) =>
    act(`lock:${yes}`, async () => {
      const r = await lockMonthAction(slug, month, yes);
      setConfirmLock(false);
      return r;
    });

  const tiles: [string, string, string][] = [
    ["worked", T.totals.worked, `${hm(totals.workedMin)}${totals.expectedMin ? ` / ${hm(totals.expectedMin)}` : ""}`],
    ["days", T.totals.days, String(totals.daysWorked)],
    ["late", T.totals.late, T.lateTotal.replace("{days}", String(totals.lateDays)).replace("{time}", hm(totals.lateMin))],
    ["absent", T.totals.absent, String(totals.absentDays)],
    ["over", T.totals.over, hm(totals.overMin)],
    ["look", T.totals.look, String(totals.toLook)],
  ];

  return (
    <div className="grid gap-4" data-timesheet={person.id} data-month={month}>
      <div className="flex flex-wrap items-center gap-2">
        <Link href={href(first.minus({ months: 1 }))} aria-label={T.prevMonth} className="grid h-10 w-10 place-items-center rounded-ctl border border-line bg-surface text-ink-700 hover:bg-sunken" data-ts-prev>
          <ChevronLeft className="h-4 w-4 rtl:rotate-180" />
        </Link>
        {!isThisMonth ? (
          <Link href={href(first.plus({ months: 1 }))} aria-label={T.nextMonth} className="grid h-10 w-10 place-items-center rounded-ctl border border-line bg-surface text-ink-700 hover:bg-sunken" data-ts-next>
            <ChevronRight className="h-4 w-4 rtl:rotate-180" />
          </Link>
        ) : (
          <span className="grid h-10 w-10 place-items-center rounded-ctl border border-line text-ink-300">
            <ChevronRight className="h-4 w-4 rtl:rotate-180" />
          </span>
        )}
        <span className="text-sm font-semibold text-ink-900">{fmt.date(`${month}-01`, "LLLL yyyy")}</span>
        {locked && (
          <Badge status="brand">
            <Lock className="h-3.5 w-3.5" />
            <span data-ts-locked>{T.locked}</span>
          </Badge>
        )}
        <div className="ms-auto flex flex-wrap gap-2">
          {own && canFix && (
            <Button size="sm" variant="outline" onClick={() => setAdding("ask")} data-ts-ask>
              {T.askFix}
            </Button>
          )}
          {canMark && (
            <Button size="sm" variant="outline" onClick={() => setAdding("mark")} data-ts-mark>
              <Plus className="h-4 w-4" />
              {T.mark}
            </Button>
          )}
          {team && monthEnded && (
            <Button
              size="sm"
              variant={locked ? "ghost" : "soft"}
              onClick={() => (locked ? lock(false) : setConfirmLock(true))}
              loading={busy?.startsWith("lock:")}
              data-ts-lock={locked ? "unlock" : "lock"}
            >
              {locked ? <LockOpen className="h-4 w-4" /> : <Lock className="h-4 w-4" />}
              {locked ? T.unlock : T.lock}
            </Button>
          )}
        </div>
      </div>
      {locked && <p className="-mt-2 text-[0.8125rem] text-ink-500">{T.lockedHint}</p>}

      <div className="@container">
        <div className="grid grid-cols-2 gap-2 @lg:grid-cols-3">
        {tiles.map(([key, label, value]) => (
          <Card key={key}>
            <div className="px-3 py-2.5" data-ts-total={key}>
              <div className="text-[0.75rem] font-medium text-ink-500">{label}</div>
              <div className="text-base font-semibold text-ink-900 tnum">
                <bdi>{value}</bdi>
              </div>
            </div>
          </Card>
        ))}
        </div>
      </div>

      <Card>
        <ul className="divide-y divide-line" data-ts-days>
          {days.map((d) => (
            <li key={d.date} className="grid gap-2 px-4 py-3" data-ts-day={d.date} data-status={d.status}>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <span className="min-w-[6.5rem] text-sm font-semibold text-ink-900">{fmt.date(d.date, "ccc d LLL")}</span>
                <span className="text-[0.8125rem] text-ink-500 tnum">{d.expected.length ? <bdi>{rangesText(d.expected)}</bdi> : T.status.off}</span>
                <span className="ms-auto flex flex-wrap items-center gap-2">
                  {(d.punches.length > 0 || d.expected.length > 0) && (
                    <Badge status={STATUS_BADGE[d.status]}>
                      <span data-ts-status={d.status}>{T.status[d.status]}</span>
                    </Badge>
                  )}
                  {d.workedMin > 0 && <span className="text-[0.8125rem] font-semibold text-ink-700 tnum">{hm(d.workedMin)}</span>}
                </span>
              </div>
              {(d.punches.length > 0 || d.flags.length > 0 || (team && d.activity)) && (
                <div className="flex flex-wrap items-center gap-1.5">
                  {d.punches.map((p) => {
                    const doubtful = p.confidence === "check" && !p.accepted && !p.voided;
                    return (
                      <span key={p.id} className="inline-flex items-center gap-1">
                        <PunchChip p={p} tz={tz} slug={team ? slug : undefined} />
                        {canMark && doubtful && (
                          <>
                            <Button size="sm" variant="ghost" onClick={() => act(`a:${p.id}`, () => markAction(slug, { kind: "accept", punchId: p.id, reason: "" }))} loading={busy === `a:${p.id}`} data-ts-accept={p.id}>
                              {T.accept}
                            </Button>
                            <Button size="sm" variant="ghost" onClick={() => act(`v:${p.id}`, () => markAction(slug, { kind: "void", punchId: p.id, reason: "" }))} loading={busy === `v:${p.id}`} data-ts-void={p.id}>
                              {T.setAside}
                            </Button>
                          </>
                        )}
                        {own && canFix && !p.voided && p.way !== "fix" && !canMark && (
                          <button type="button" onClick={() => setVoiding(p)} className="text-[0.75rem] text-ink-500 underline-offset-2 hover:underline" data-ts-ask-void={p.id}>
                            {T.fixVoid}
                          </button>
                        )}
                      </span>
                    );
                  })}
                  <FlagChips day={d} />
                  {team && d.activity && (
                    <span className="text-[0.75rem] text-ink-500 tnum" data-ts-activity>
                      {T.activity.replace("{from}", fmt.time(d.activity.first)).replace("{to}", fmt.time(d.activity.last))}
                    </span>
                  )}
                </div>
              )}
            </li>
          ))}
        </ul>
      </Card>

      {fixes.length > 0 && (
        <Card>
          <div className="border-b border-line px-4 py-3 text-sm font-semibold text-ink-900">{T.fixesTitle}</div>
          <ul className="divide-y divide-line" data-ts-fixes>
            {fixes.map((f) => (
              <li key={f.id} className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3" data-ts-fix={f.status}>
                <div className="min-w-0 flex-1">
                  <div className="text-sm text-ink-900 tnum">
                    {T.fixLine[f.kind].replace("{kind}", T.punchKind[f.punchKind]).replace("{time}", `${fmt.date(f.at, "d LLL")} ${fmt.time(f.at)}`)}
                  </div>
                  <div className="text-[0.8125rem] text-ink-500">
                    {[f.reason, f.askedBy && T.askedBy.replace("{name}", f.askedBy), f.note].filter(Boolean).join(" · ")}
                  </div>
                </div>
                <Badge status={FIX_BADGE[f.status]}>{T.fixStatus[f.status]}</Badge>
                {team && mayDecide && canFix && f.status === "pending" && (
                  <div className="flex gap-2">
                    <Button size="sm" variant="outline" onClick={() => act(`r:${f.id}`, () => decideFixAction(slug, f.id, false))} loading={busy === `r:${f.id}`} data-ts-reject={f.id}>
                      {T.reject}
                    </Button>
                    <Button size="sm" onClick={() => act(`y:${f.id}`, () => decideFixAction(slug, f.id, true))} loading={busy === `y:${f.id}`} data-ts-approve={f.id}>
                      {T.approve}
                    </Button>
                  </div>
                )}
              </li>
            ))}
          </ul>
        </Card>
      )}

      {adding && (
        <AddSheet
          open
          onClose={() => setAdding(null)}
          slug={slug}
          mode={adding}
          memberId={person.id}
          title={adding === "ask" ? T.askFix : T.markTitle.replace("{name}", person.name)}
          date={isThisMonth ? today : first.endOf("month").toISODate()!}
          today={today}
        />
      )}
      <VoidAskSheet open={!!voiding} onClose={() => setVoiding(null)} slug={slug} punch={voiding} tz={tz} />
      <ConfirmDialog
        open={confirmLock}
        onClose={() => setConfirmLock(false)}
        onConfirm={() => lock(true)}
        loading={busy === "lock:true"}
        danger={false}
        title={T.lock}
        body={T.lockConfirm.replace("{month}", fmt.date(`${month}-01`, "LLLL yyyy"))}
        confirmLabel={T.lock}
        cancelLabel={t.common.cancel}
      />
    </div>
  );
}
