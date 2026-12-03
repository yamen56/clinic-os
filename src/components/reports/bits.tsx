import Link from "next/link";
import { ChevronRight } from "lucide-react";

/** An empty card says so in a line. A drawing of a chart with nothing in it would be decoration. */
export function Quiet({ children }: { children: React.ReactNode }) {
  return <p className="py-6 text-center text-[0.8125rem] text-ink-400">{children}</p>;
}

/** A name and a value on one line, for a short list of figures inside a card. */
export function DefLine({ label, value, strong }: { label: React.ReactNode; value: React.ReactNode; strong?: boolean }) {
  return (
    <div className="flex items-baseline justify-between gap-3 py-1.5">
      <dt className={strong ? "font-semibold text-ink-900" : "text-ink-500"}>{label}</dt>
      <dd className={`tnum ${strong ? "font-semibold text-ink-900" : "text-ink-900"}`}>{value}</dd>
    </div>
  );
}

/** The small print under a card: how a figure is counted, said once where it is read. */
export function Footnote({ children }: { children: React.ReactNode }) {
  return <p className="border-t border-line px-5 py-3 text-[0.75rem] leading-relaxed text-ink-500">{children}</p>;
}

/** A row that opens something: a patient, a list. 40px tall, the whole row is the target. */
export function LinkRow({
  href,
  title,
  note,
  value,
}: {
  href: string | null;
  title: React.ReactNode;
  note?: React.ReactNode;
  value?: React.ReactNode;
}) {
  const inner = (
    <>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm font-medium text-ink-900">{title}</span>
        {note && <span className="block truncate text-[0.75rem] text-ink-400">{note}</span>}
      </span>
      {value !== undefined && <span className="shrink-0 text-sm font-semibold text-ink-900 tnum">{value}</span>}
      {href && <ChevronRight className="h-4 w-4 shrink-0 text-ink-400 rtl:rotate-180" aria-hidden />}
    </>
  );
  return (
    <li>
      {href ? (
        <Link href={href} className="flex min-h-12 items-center gap-3 px-5 py-2.5 transition-colors duration-140 hover:bg-ink-900/4">
          {inner}
        </Link>
      ) : (
        <div className="flex min-h-12 items-center gap-3 px-5 py-2.5">{inner}</div>
      )}
    </li>
  );
}

/**
 * Parts of a whole as one bar and a legend — booked by the desk, online, by
 * the AI — when the split is the point and the parts are few. The share is
 * printed beside each name; the bar only shows the proportion.
 */
export function ShareBar({ parts }: { parts: { key: string; label: string; n: number }[] }) {
  const total = parts.reduce((s, p) => s + p.n, 0);
  if (total <= 0) return null;
  /* Steps of the clinic's chart colour, strongest first, so the largest part reads as the main one. */
  const tone = ["bg-chart", "bg-chart/70", "bg-chart/45", "bg-chart/25", "bg-ink-900/15", "bg-ink-900/10"];
  return (
    <div className="px-5 py-4">
      <div className="flex h-2.5 w-full overflow-hidden rounded-full bg-chart-soft" aria-hidden>
        {parts.map((p, i) => (
          <span key={p.key} data-chart-mark className={`${tone[Math.min(i, tone.length - 1)]} h-full`} style={{ width: `${(p.n / total) * 100}%` }} />
        ))}
      </div>
      <ul className="mt-3 grid gap-x-4 gap-y-2 text-[0.8125rem] @md:grid-cols-2">
        {parts.map((p, i) => (
          <li key={p.key} className="flex items-center gap-2">
            <span className={`h-2.5 w-2.5 shrink-0 rounded-full ${tone[Math.min(i, tone.length - 1)]}`} aria-hidden />
            <span className="min-w-0 flex-1 truncate text-ink-700">{p.label}</span>
            <span className="shrink-0 font-semibold text-ink-900 tnum">{p.n}</span>
            <span className="w-9 shrink-0 text-end text-[0.75rem] text-ink-400 tnum">{Math.round((p.n / total) * 100)}%</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** A figure with its name, small, for a row of three or four inside a card. */
export function Stat({ label, value, sub, hook }: { label: string; value: string; sub?: string; hook?: string }) {
  return (
    <div className="min-w-0" data-stat={hook}>
      <div className="line-clamp-2 text-[0.75rem] font-medium leading-snug text-ink-500">{label}</div>
      <div className="mt-1 font-display text-lg font-semibold leading-tight text-ink-900 tnum">{value}</div>
      {sub && <div className="mt-0.5 truncate text-[0.75rem] text-ink-400">{sub}</div>}
    </div>
  );
}
