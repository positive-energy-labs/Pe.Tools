import { lossGroups, type LossGroup } from "./loss-breakdown.ts";
import type { Row } from "../calc-runs.ts";
import type { DuctSnapshot } from "../types.ts";

export interface SplitPart {
  dp: number;
  ids: number[];
  unpriced: number;
}
export interface Split {
  rows: readonly Row[];
  unit: SplitPart;
  duct: SplitPart;
  terminal: SplitPart;
  groups: LossGroup[];
}

const BREAKDOWN_BY_SIZE = false;

export function splitOf(
  snapshot: DuctSnapshot,
  rows: readonly Row[],
  equipment: ReadonlySet<number>,
): Split {
  const part = (): SplitPart => ({ dp: 0, ids: [], unpriced: 0 });
  const split: Split = {
    rows,
    unit: part(),
    duct: part(),
    terminal: part(),
    groups: lossGroups(snapshot, rows, { bySize: BREAKDOWN_BY_SIZE }),
  };
  for (const row of rows) {
    const to =
      row.kind === "terminal" ? split.terminal : equipment.has(row.id) ? split.unit : split.duct;
    if (row.dp == null || row.error) to.unpriced++;
    to.dp += row.dp ?? 0;
    if (!to.ids.includes(row.id)) to.ids.push(row.id);
  }
  return split;
}
