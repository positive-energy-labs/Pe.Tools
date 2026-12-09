/**
 * The key to a drawing's encoding, small and on the page ground, in a corner of the drawing. A
 * `ramp` is a band of swatches with its breaks under the seams; `rows` are one stroke sample, a
 * word and a count each. A value the encoding cannot read is a row too (`missing`), never left out:
 * blank reads as safe. The drawing owns the meaning (what a bin is, its stroke); this owns the look.
 */

import { useHint } from "@pe/ui/overlay";

const SWATCH_W = 64;

/** A line sample as the drawing inks it. `dash` is a `strokeDasharray` (encoding's `dashOf`). */
export interface LegendStroke {
  ink: string;
  width: number;
  dash?: string | null;
  /** A direction arrow on the sample (a flow encoding's known bin). */
  arrow?: boolean;
  shape?: "box";
  fill?: string;
}

declare const shortWord: unique symbol;
export type LegendWord = string & { readonly [shortWord]: true };

/** Validate dynamic labels at the boundary; explanations belong in `says`. */
export function legendWord(text: string): LegendWord {
  if (!text.trim() || /[.!?](?:\s|$)/.test(text) || text.trim().split(/\s+/).length > 4)
    throw new Error(`Legend word must be one to four words without sentences: ${text}`);
  return text as LegendWord;
}

export interface LegendRow {
  key: string;
  stroke: LegendStroke;
  word: LegendWord;
  count?: number;
  says?: string;
}

interface LegendStep {
  key: string;
  ink: string;
  says?: string;
}

export interface LegendProps {
  /** The reading's name, then its unit after a comma. */
  label: string;
  unit?: string;
  /** The reading's one sentence, the legend's tooltip. */
  says?: string;
  /** Stable name for the legend's reading, as `data-legend`. */
  reading?: string;
  /** A sequential reading: the swatches and one break label per seam plus both ends. */
  ramp?: { steps: readonly LegendStep[]; breaks: readonly string[] };
  /** A categorical, weight or flow reading: one row per bin. */
  rows?: readonly LegendRow[];
  /** The row for elements the reading cannot read; absent draws none. */
  missing?: LegendRow | null;
  className?: string;
}

function StrokeSample({ stroke }: { stroke: LegendStroke }) {
  return (
    <svg aria-hidden width={28} height={12} viewBox="0 0 28 12" className="shrink-0">
      {stroke.shape === "box" ? (
        <rect
          x={9}
          y={1}
          width={10}
          height={10}
          fill={stroke.fill ?? "none"}
          stroke={stroke.ink}
          strokeWidth={stroke.width}
          strokeDasharray={stroke.dash ?? undefined}
        />
      ) : (
        <line
          x1={2}
          y1={6}
          x2={26}
          y2={6}
          stroke={stroke.ink}
          strokeWidth={Math.min(stroke.width, 8)}
          strokeDasharray={stroke.dash ?? undefined}
        />
      )}
      {stroke.arrow ? (
        <path d="M12 2.5 17 6 12 9.5" fill="none" stroke="var(--page)" strokeWidth={4} />
      ) : null}
      {stroke.arrow ? (
        <path d="M12 2.5 17 6 12 9.5" fill="none" stroke={stroke.ink} strokeWidth={1.5} />
      ) : null}
    </svg>
  );
}

const Count = ({ n }: { n: number }) => (
  <span className="min-w-6 text-right font-mono text-ink-2">{n}</span>
);

export function Legend({
  label,
  unit,
  says,
  reading,
  ramp,
  rows,
  missing,
  className = "",
}: LegendProps) {
  return (
    <section
      {...useHint(says)}
      aria-label={`${label} legend`}
      data-legend={reading ?? label}
      data-ground="page"
      className={`flex flex-col gap-1 px-2 py-1 text-small select-none ${className}`}
    >
      <span className="text-ink-2">
        {label}
        {unit ? `, ${unit}` : null}
      </span>
      {ramp ? (
        <div className="flex flex-col">
          <div className="flex gap-0.5" data-legend-band="">
            {ramp.steps.map((step) => (
              <span
                key={step.key}
                {...useHint(step.says)}
                className="h-2.5"
                style={{ width: SWATCH_W, background: step.ink }}
              />
            ))}
          </div>
          {/* The min under the band's left end, each break under its seam, the max under the right end. */}
          <div
            className="relative h-4 font-mono text-ink-2"
            style={{ width: ramp.steps.length * (SWATCH_W + 2) - 2 }}
          >
            {ramp.breaks.map((text, i, all) => (
              <span
                key={i}
                className="absolute whitespace-nowrap"
                style={
                  i === all.length - 1
                    ? { top: 0, right: 0 }
                    : {
                        top: 0,
                        left: i * (SWATCH_W + 2) - (i ? 1 : 0),
                        transform: i ? "translateX(-50%)" : undefined,
                      }
                }
              >
                {text}
              </span>
            ))}
          </div>
        </div>
      ) : rows?.length ? (
        <div className="grid grid-cols-[auto_1fr_auto] items-center gap-x-2">
          {rows.map((row) => (
            <div
              key={row.key}
              {...useHint(row.says)}
              className="col-span-3 grid grid-cols-subgrid items-center"
              data-bin={row.key}
            >
              <StrokeSample stroke={row.stroke} />
              <span className="whitespace-nowrap">{legendWord(row.word)}</span>
              {row.count != null ? <Count n={row.count} /> : <span />}
            </div>
          ))}
        </div>
      ) : null}
      {missing ? (
        <div {...useHint(missing.says)} className="flex items-center gap-2" data-bin={missing.key}>
          <StrokeSample stroke={missing.stroke} />
          <span className="text-ink-2 whitespace-nowrap">{legendWord(missing.word)}</span>
          {missing.count != null ? <Count n={missing.count} /> : null}
        </div>
      ) : null}
    </section>
  );
}
