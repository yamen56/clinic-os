import Link from "next/link";
import { ArrowDownRight, ArrowUpRight, ChevronRight, Minus } from "lucide-react";
import { Sparkline } from "@/components/ui/chart";

/**
 * One report on the Overview: its name, the number it is opened for, how
 * that moved, the period's shape, and the whole card a way into the report.
 *
 * Two to a row on a phone, so the shape sits under the number in a strip of
 * its own height — every card keeps that strip, drawn or not, so the cards
 * in a row stay one height.
 */
export function AreaCard({
  href,
  label,
  value,
  sub,
  delta,
  upIsGood = true,
  series,
  hook,
}: {
  href: string;
  label: string;
  value: string;
  sub: string;
  delta: number | null;
  upIsGood?: boolean;
  series?: number[];
  hook: string;
}) {
  const good = delta === null || delta === 0 ? null : delta > 0 === upIsGood;
  const Arrow = !delta ? Minus : delta > 0 ? ArrowUpRight : ArrowDownRight;
  const shape = series && series.some((v) => v > 0) ? series : null;
  return (
    <Link
      href={href}
      className="group flex min-w-0 flex-col rounded-card border border-line bg-glass p-4 shadow-card transition-shadow duration-220 ease-out hover:shadow-pop"
      data-area={hook}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="truncate text-[0.8125rem] font-semibold text-ink-700">{label}</span>
        <ChevronRight
          className="h-4 w-4 shrink-0 text-ink-400 transition-transform duration-140 group-hover:translate-x-0.5 rtl:rotate-180 rtl:group-hover:-translate-x-0.5"
          aria-hidden
        />
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="font-display text-[1.25rem] font-semibold leading-none tracking-tight text-ink-900 tnum sm:text-[1.375rem]">{value}</span>
        {delta !== null && (
          <span
            className={`inline-flex items-center gap-0.5 rounded-full px-1.5 py-0.5 text-[0.75rem] font-semibold tnum ${
              good === null ? "bg-ink-900/5 text-ink-500" : good ? "bg-st-confirmed-soft text-st-confirmed" : "bg-danger-soft text-danger"
            }`}
          >
            <Arrow className="h-3 w-3" aria-hidden />
            {Math.abs(delta) > 999 ? "999+" : Math.abs(delta)}%
          </span>
        )}
      </div>
      <div className="mt-1.5 truncate text-[0.75rem] text-ink-400">{sub}</div>
      <div className="mt-auto h-8 w-full pt-2" aria-hidden>
        {shape && <Sparkline values={shape} className="h-6" />}
      </div>
    </Link>
  );
}
