import { ArrowDownRight, ArrowUpRight, Minus } from "lucide-react";
import { Card } from "@/components/ui/card";

export type TileProps = {
  label: string;
  value: string;
  sub: string;
  /** Change against the period before; absent on a figure that has no "before". */
  delta?: number | null;
  /** `pct`: percent more or less. `pts`: a rate's change in points (12% against 9% is +3). */
  unit?: "pct" | "pts";
  /** Whether more of this is good news — more collected is, more missed visits are not. */
  upIsGood?: boolean;
  negative?: boolean;
  /** For QA: which figure this is, whatever language it is labelled in. */
  hook: string;
};

export type TileWords = { more: string; less: string; same: string; morePts: string; lessPts: string };

/**
 * One figure of a report: its name and how it moved on one line, the number
 * under it — the largest thing on the card — and a quiet line of context.
 * Moved here from Finance → Analytics with the reports (2026-12-03).
 */
export function Tile({
  label,
  value,
  sub,
  delta: d,
  unit = "pct",
  upIsGood = true,
  negative,
  hook,
  words,
  className = "",
}: TileProps & { words: TileWords; className?: string }) {
  const good = d === null || d === undefined || d === 0 ? null : d > 0 === upIsGood;
  const Arrow = !d ? Minus : d > 0 ? ArrowUpRight : ArrowDownRight;
  const said =
    d === null || d === undefined
      ? ""
      : d === 0
        ? words.same
        : (unit === "pts" ? (d > 0 ? words.morePts : words.lessPts) : d > 0 ? words.more : words.less).replace("{pct}", String(Math.abs(d)));
  return (
    <Card className={`p-4 ${className}`}>
      <div data-figure={hook}>
        <div className="flex min-h-6 items-center justify-between gap-2">
          <span className="truncate text-[0.8125rem] font-medium text-ink-500">{label}</span>
          {d !== null && d !== undefined && (
            /*
              Direction is the arrow and the word, never the colour alone: the
              tint only says whether the direction is good news, and the title
              spells it out for a screen reader.
            */
            <span
              title={said}
              className={`inline-flex shrink-0 items-center gap-0.5 rounded-full px-1.5 py-0.5 text-[0.75rem] font-semibold tnum ${
                good === null ? "bg-ink-900/5 text-ink-500" : good ? "bg-st-confirmed-soft text-st-confirmed" : "bg-danger-soft text-danger"
              }`}
            >
              <Arrow className="h-3 w-3" aria-hidden />
              {Math.abs(d) > 999 ? "999+" : Math.abs(d)}
              {unit === "pts" ? "" : "%"}
              <span className="sr-only">{said}</span>
            </span>
          )}
        </div>
        {/* Smaller on a phone, where two tiles share a row: a five-figure amount keeps its currency on its line. */}
        <div
          className={`mt-2 font-display text-[1.125rem] font-semibold leading-tight tracking-tight sm:text-[1.5rem] sm:leading-none ${
            negative ? "text-danger" : "text-ink-900"
          }`}
        >
          {value}
        </div>
        <div className="mt-2 min-h-4 truncate text-[0.75rem] text-ink-400">{sub}</div>
      </div>
    </Card>
  );
}

/**
 * A row of figures: two to a row on a phone, all on one row when the page has
 * the room — measured on the page, not the screen, so an open side menu on a
 * tablet does not squeeze four figures into a strip (2026-12-02).
 */
export function TileRow({ children, count }: { children: React.ReactNode; count: number }) {
  return (
    <div className="@container mb-4">
      <div className={`grid grid-cols-2 gap-3 ${count >= 4 ? "@3xl:grid-cols-4" : count === 3 ? "@2xl:grid-cols-3" : ""}`}>{children}</div>
    </div>
  );
}
