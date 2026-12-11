/**
 * Proportions with an honest legend. Segments spend the viz ladder by index (`viz: 1..6`), never a
 * meaning role; width, order and the legend carry meaning, colour only speeds it up. An empty
 * denominator renders nothing: the caller owns its empty state.
 */
import { useHint } from "@pe/ui/overlay";
import { vizVar, type VizIndex } from "./primitives";

export interface CoverageSegment {
  label: string;
  count: number;
  /** Viz-ladder rung. Indexed, not named: 1..6. */
  viz: VizIndex;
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
  const tail = { label: "unaccounted", count: denom - sum, fill: "var(--recess)" };
  const bars = [
    ...segments.map((s) => ({
      ...s,
      fill: `color-mix(in srgb, ${vizVar(s.viz)} 55%, transparent)`,
    })),
    ...(sum < denom ? [tail] : []),
  ];
  return (
    <div>
      <div className="flex h-2.5 overflow-hidden border border-line">
        {bars.map((s) => (
          <div
            key={s.label}
            {...useHint(`${s.label}: ${s.count}`)}
            style={{ width: `${(s.count / denom) * 100}%`, backgroundColor: s.fill }}
          />
        ))}
      </div>
      <div className="mt-1 flex flex-wrap gap-x-3 font-mono">
        {segments.map((s) => (
          <span key={s.label} className="inline-flex items-center gap-1">
            <span className="inline-block size-2" style={{ backgroundColor: vizVar(s.viz) }} />
            <span className="text-ink-2">{s.label}</span> {s.count}
          </span>
        ))}
        {typeof total === "number" && <span className="text-ink-2">of {total}</span>}
      </div>
    </div>
  );
}
