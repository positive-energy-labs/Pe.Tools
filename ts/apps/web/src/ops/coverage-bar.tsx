/**
 * Proportions with an honest legend. Segments spend the viz ladder by index (`viz: 1..6`), never a
 * meaning role; width, order and the legend carry meaning, colour only speeds it up. An empty
 * denominator renders nothing: the caller owns its EmptyState.
 */
import { token } from "@pe/kit/lib/token";
import "@pe/kit/lang/lang.css";
import { TooltipHint } from "@pe/kit/lang/tooltip";

export interface CoverageSegment {
  label: string;
  count: number;
  /** Viz-ladder rung. Indexed, not named: 1..6. */
  viz: 1 | 2 | 3 | 4 | 5 | 6;
}

export function CoverageBar({
  segments,
  total,
}: {
  segments: readonly CoverageSegment[];
  /** Denominator; defaults to the segment sum. A shortfall renders as an unaccounted tail. */
  total?: number;
}) {
  const sum = segments.reduce((acc, s) => acc + s.count, 0);
  const denom = total ?? sum;
  if (denom <= 0) return null;
  return (
    <div>
      <div className="flex h-2.5 overflow-hidden border border-line">
        {segments.map((s) => (
          <TooltipHint content={`${s.label}: ${s.count}`} key={s.label}>
            <div
              className="border-r border-on"
              style={{
                width: `${(s.count / denom) * 100}%`,
                backgroundColor: `color-mix(in srgb, ${token(`viz-${s.viz}`)} 55%, transparent)`,
              }}
            />
          </TooltipHint>
        ))}
        {sum < denom && (
          <TooltipHint content={`unaccounted: ${denom - sum}`}>
            <div
              className="bg-(--pe-recess)"
              style={{ width: `${((denom - sum) / denom) * 100}%` }}
            />
          </TooltipHint>
        )}
      </div>
      <div className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5">
        {segments.map((s) => (
          <span key={s.label} className="inline-flex items-center gap-1 t-small face-mono text-ink">
            <span
              className="inline-block size-[7px] rounded-[1px]"
              style={{ backgroundColor: token(`viz-${s.viz}`) }}
            />
            <span className="text-ink-2">{s.label}</span> {s.count}
          </span>
        ))}
        {typeof total === "number" && <span className="text-ink-2">of {total}</span>}
      </div>
    </div>
  );
}
