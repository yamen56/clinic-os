import { DAY_KEYS } from "@/lib/hours";

/**
 * When the clinic is busy: hours down the side, the seven days across, each
 * cell's count printed in it and its depth of the clinic's chart colour
 * showing how busy it was. Nothing depends on hovering — the number is there —
 * so it reads the same on a phone, and seven columns fit a 360px screen.
 *
 * Only the hours the clinic actually used are drawn, with gaps of up to two
 * quiet hours kept so a lunch break still reads as one: a 24-row grid of
 * empty nights — or one 00:30 visit stretching it — would push the answer
 * off the screen.
 */
export function Heatmap({
  heat,
  dayNames,
  hourLabel,
  peakLine,
  weekStart = 0,
}: {
  /** [weekday 0 = Sunday][hour] → count. */
  heat: number[][];
  /** Short day names, Sunday first. */
  dayNames: string[];
  /** "9:00"-style label for an hour. */
  hourLabel: (h: number) => string;
  /** The sentence over the grid, naming the busiest slot. */
  peakLine: string;
  /** Which weekday the grid starts on (6 = Saturday, the Jordanian week). */
  weekStart?: number;
}) {
  const days = Array.from({ length: 7 }, (_, i) => (weekStart + i) % 7);
  const used = Array.from({ length: 24 }, (_, h) => h).filter((h) => days.some((d) => heat[d][h] > 0));
  if (!used.length) return null;
  const hours: number[] = [];
  used.forEach((h, i) => {
    const prev = used[i - 1];
    if (prev !== undefined && h - prev > 1 && h - prev <= 3) for (let g = prev + 1; g < h; g++) hours.push(g);
    hours.push(h);
  });
  const max = Math.max(1, ...heat.flat());
  return (
    <div className="px-5 py-4" data-heatmap>
      <p className="mb-3 text-[0.8125rem] text-ink-700">{peakLine}</p>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[19rem] border-separate border-spacing-1 text-center text-[0.6875rem]">
          <thead>
            <tr>
              <th className="w-12" />
              {days.map((d) => (
                <th key={d} scope="col" className="font-medium text-ink-500">
                  {dayNames[d]}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {hours.map((h) => (
              <tr key={h}>
                <th scope="row" className="whitespace-nowrap pe-1 text-end font-medium text-ink-400 tnum">
                  {hourLabel(h)}
                </th>
                {days.map((d) => {
                  const n = heat[d][h];
                  const pct = n > 0 ? Math.round(15 + (n / max) * 85) : 0;
                  return (
                    <td
                      key={d}
                      data-heat={`${DAY_KEYS[d]}-${h}`}
                      className={`h-7 rounded-md tnum ${n === 0 ? "bg-ink-900/4 text-transparent" : pct > 55 ? "text-surface" : "text-ink-900"}`}
                      style={n > 0 ? { background: `color-mix(in oklab, var(--color-chart) ${pct}%, var(--color-chart-soft))` } : undefined}
                    >
                      {n > 0 ? n : "·"}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
