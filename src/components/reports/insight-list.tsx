import Link from "next/link";
import { ArrowUpRight, CircleAlert, CircleCheck, Info, TriangleAlert } from "lucide-react";
import { Card, CardHeader } from "@/components/ui/card";
import type { Dict } from "@/lib/i18n/en";
import type { Insight, Severity } from "@/lib/reports/insights";

const LOOK: Record<Severity, { icon: typeof TriangleAlert; chip: string }> = {
  high: { icon: TriangleAlert, chip: "bg-danger-soft text-danger" },
  medium: { icon: CircleAlert, chip: "bg-st-late-soft text-st-late" },
  low: { icon: Info, chip: "bg-ink-900/5 text-ink-500" },
};

const fill = (s: string, vars: Record<string, string | number>) => s.replace(/\{(\w+)\}/g, (_, k) => String(vars[k] ?? ""));

/**
 * What needs attention, as a short list: how urgent (an icon and a word,
 * never the colour alone), what is wrong with its number, what to do about
 * it, and one button that goes to the screen where it is fixed.
 *
 * Server-rendered. `money` formats an amount in the clinic's currency.
 */
export function InsightList({
  insights,
  words,
  money,
  title,
  sub,
  empty,
  max = 6,
}: {
  insights: Insight[];
  words: Dict["reports"];
  money: (n: number) => string;
  title: string;
  sub?: string;
  /** Said when nothing needs attention. Without it, an empty list draws nothing. */
  empty?: string;
  max?: number;
}) {
  if (insights.length === 0 && !empty) return null;
  const I = words.insights as Record<Insight["key"], { title: string; advice: string; action: string }>;
  return (
    <Card className="mb-4">
      <div className="@container" data-insights={insights.length}>
        <CardHeader title={title} sub={sub} />
        {insights.length === 0 ? (
          <div className="flex items-center gap-3 px-5 py-4">
            <span className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-st-confirmed-soft text-st-confirmed">
              <CircleCheck className="h-5 w-5" aria-hidden />
            </span>
            <p className="text-sm text-ink-700">{empty}</p>
          </div>
        ) : (
          <ul className="divide-y divide-line">
            {insights.slice(0, max).map((x) => {
              const look = LOOK[x.severity];
              const Icon = look.icon;
              const vars = { ...x.vars, ...(typeof x.vars.amount === "number" ? { amount: money(x.vars.amount) } : {}) };
              const reason = typeof x.vars.reason === "string" ? (words.failReasons as Record<string, string>)[x.vars.reason] ?? "" : "";
              return (
                <li key={x.key} className="flex flex-col gap-3 px-5 py-4 @xl:flex-row @xl:items-center" data-insight={x.key} data-severity={x.severity}>
                  <span className={`inline-flex w-fit shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[0.75rem] font-semibold ${look.chip}`}>
                    <Icon className="h-3.5 w-3.5" aria-hidden />
                    {words.severity[x.severity]}
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-semibold text-ink-900">{fill(I[x.key].title, { ...vars, reason })}</p>
                    <p className="mt-0.5 text-[0.8125rem] leading-relaxed text-ink-500">{fill(I[x.key].advice, { ...vars, reason })}</p>
                  </div>
                  <Link
                    href={x.href}
                    className="inline-flex min-h-10 w-fit shrink-0 items-center gap-1.5 rounded-full border border-line bg-surface px-3.5 text-[0.8125rem] font-semibold text-ink-900 transition-colors duration-140 hover:bg-ink-900/4"
                    data-insight-action={x.action}
                  >
                    {x.action === "fix" ? I[x.key].action : words.openReport}
                    <ArrowUpRight className="h-3.5 w-3.5 rtl:-scale-x-100" aria-hidden />
                  </Link>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </Card>
  );
}
