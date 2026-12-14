import type { FanWriteCell } from "@pe/ducts-contract/product/fans";
import type { APPLY_ROWS } from "../staged.ts";

type Covers<T extends Record<C, unknown>, C extends string> = [T, C];
/** Every cell the Fans `writes` map lands has its request rows in the table. */
export type Covered = Covers<typeof APPLY_ROWS, FanWriteCell>;
// @ts-expect-error A written cell with no table entry is refused.
export type Missing = Covers<typeof APPLY_ROWS, FanWriteCell | "noiseLimit">;
