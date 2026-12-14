import type { FanCellDraws } from "../calc.ts";

export const route: FanCellDraws["writeIntent"] = {};
// @ts-expect-error A per-element cell with an empty draw is refused.
export const blank: FanCellDraws["flows"] = {};
