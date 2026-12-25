import type { DuctSnapshot } from "./types.ts";
export type CalcSnapshot = Pick<DuctSnapshot, "nodes" | "segments" | "document" | "slots"> &
  Partial<
    Pick<
      DuctSnapshot,
      | "issues"
      | "tolerances"
      | "walk"
      | "reach"
      | "store"
      | "parameterCohorts"
      | "requiredEspTargets"
    >
  >;
