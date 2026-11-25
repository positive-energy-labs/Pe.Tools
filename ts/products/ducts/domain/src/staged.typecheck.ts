import type { FanWriteCell } from "@pe/fans-contract/product";
import type { APPLY_ROWS } from "./staged.ts";
import type { CellSegment } from "./stage-issue.ts";

type Covers<T extends Record<C, unknown>, C extends string> = [T, C];
/** Every cell the Fans `writes` map lands has its request rows in the table. */
export type Covered = Covers<typeof APPLY_ROWS, FanWriteCell>;
// @ts-expect-error A written cell with no table entry is refused.
export type Missing = Covers<typeof APPLY_ROWS, FanWriteCell | "noiseLimit">;
// @ts-expect-error A cell the declaration does not write names no focusable segment.
export const unwritten: CellSegment = "ratedEsp";
