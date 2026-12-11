/**
 * The drawing's key to its encoding: `Encoding` read into `Legend` (the look lives in `../legend`). A sequential scale is a band of its ramp with the breaks under it and the
 * group's max element named (a click selects it); line weight and categories are rows of their own
 * stroke with a count in this group. Missing values are a row, never left out.
 */
import { Legend, legendWord, type LegendRow, type LegendStroke } from "../legend";

import { Button } from "@pe/ui/write";
import { useHint } from "@pe/ui/overlay";
import { dashOf, formatQuantity, type Encoding, type Stroke } from "../encoding.tsx";

const strokeOf = (stroke: Stroke, arrow = false): LegendStroke => ({
  ink: stroke.ink,
  width: stroke.width,
  dash: dashOf(stroke.dash),
  arrow,
});

export function ScaleLegend({
  encoding,
  counts,
  nameOf,
  onSelect,
  className,
}: {
  encoding: Encoding;
  counts: ReadonlyMap<string, number>;
  nameOf: (id: number) => string | null;
  onSelect: (id: number) => void;
  className?: string;
}) {
  const { quantity } = encoding;
  const ramp = Object.entries(encoding.bins).filter(([key]) => key !== "missing");
  const f = (n: number) => (quantity ? formatQuantity(quantity, n) : String(n));
  const gap = encoding.bins.missing;
  const gapCount = counts.get("missing") ?? 0;
  const foot =
    quantity && quantity.maxId != null && quantity.max != null ? (
      <span className="flex items-center gap-1 whitespace-nowrap" data-scale-max={quantity.maxId}>
        max <span className="font-mono">{f(quantity.max)}</span> {quantity.unit} at
        <Button
          kind="quiet"
          label={nameOf(quantity.maxId) ?? "an unnamed element"}
          hint={`select ${nameOf(quantity.maxId) ?? "it"}`}
          onPress={() => onSelect(quantity.maxId!)}
        />
      </span>
    ) : quantity ? (
      <span {...useHint("No element in this system has a value")} className="text-ink-2">
        no values
      </span>
    ) : null;
  const rows: LegendRow[] = ramp.map(([key, bin]) => ({
    key,
    stroke: strokeOf(bin.stroke, encoding.kind === "flow" && key === "known"),
    word: bin.word,
    count: counts.get(key) ?? 0,
    says: bin.says,
  }));

  return (
    <div>
      <Legend
        className={className}
        reading={encoding.key}
        label={encoding.label}
        unit={quantity?.unit}
        says={encoding.says}
        ramp={
          encoding.kind === "sequential"
            ? {
                steps: ramp.map(([key, bin]) => ({
                  key,
                  ink: bin.stroke.ink,
                  says: `${bin.word}: ${counts.get(key) ?? 0} elements`,
                })),
                breaks:
                  quantity && quantity.min != null && quantity.max != null
                    ? [quantity.min, ...quantity.edges, quantity.max].map(f)
                    : [],
              }
            : undefined
        }
        rows={rows}
        missing={
          gapCount && gap
            ? {
                key: "missing",
                stroke: strokeOf(gap.stroke),
                word: legendWord("no value"),
                count: gapCount,
                says: gap.says,
              }
            : null
        }
      />
      {foot}
    </div>
  );
}
