import {
  opEffect as nativeOpEffect,
  opCardinality,
  opCost,
  opSubject,
  opTouches,
} from "../../generated/host-ops.generated.ts";
import type { HostOperationDefinition } from "../contracts/index.ts";
export const opEffect = { ...nativeOpEffect, WorkWrite: "WorkWrite" } as const;
export { opCardinality, opCost, opSubject, opTouches };
type Value<T> = T[keyof T];
export interface CatalogAxes {
  subject: Value<typeof opSubject>;
  touches: readonly Value<typeof opTouches>[];
  effect: Value<typeof opEffect>;
  cost: Value<typeof opCost>;
  cardinality: Value<typeof opCardinality>;
  cap?: number;
  internal?: boolean;
  /** TransactRead's declaration that every transaction it opens is rolled back (ADR 0028). */
  rollsBack?: boolean;
}
export interface CatalogLink extends CatalogAxes {
  key: string;
  uses: readonly (
    | string
    | { key: string; cardinality: Value<typeof opCardinality>; cap?: number }
  )[];
  /** A ModelWrite's seal-at-preview entry: TransactRead, rolled back, same Touches. */
  previewBy?: string;
  derive?: NonNullable<import("./command.ts").Command["derivation"]>["derive"];
  preview?: NonNullable<import("./command.ts").Command["derivation"]>["preview"];
}
export function axis<T extends string>(values: Record<string, T>, value: string): T {
  const found = Object.values(values).find((candidate) => candidate === value);
  if (found === undefined) throw Error(`Unknown native axis: ${value}`);
  return found;
}
/** The native metadata projection shared by host catalog rows and browser read handles. */
export function nativeAxes(
  op: Omit<HostOperationDefinition, "intent" | "rollsBack" | "usesTransactions">,
): CatalogAxes {
  return {
    subject: axis(opSubject, op.subject),
    touches: op.touches.split(", ").map((touch) => axis(opTouches, touch)),
    effect: axis(opEffect, op.effect),
    cost: op.costTier,
    cardinality: axis(opCardinality, op.cardinality),
    internal: op.internal,
    rollsBack: op.effect === "TransactRead",
  };
}
