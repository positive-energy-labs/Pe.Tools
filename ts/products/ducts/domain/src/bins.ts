import type { DuctInferenceGrade } from "@pe/ducts-contract/duct-systems/ducts-pricing-read";

export type DuctBin = "diagnostic" | "blocking";

export const BLOCKING_KINDS: ReadonlySet<string> = new Set([
  "open-end",
  "loop-by-inference",
  "no-fan",
  "no-terminal-flow",
  "no-flow",
  "implausible-loss",
]);

export function bin(item: { kind: string; grade?: DuctInferenceGrade | null }): DuctBin {
  if (item.grade) return item.grade === "anomalous" ? "blocking" : "diagnostic";
  return BLOCKING_KINDS.has(item.kind) ? "blocking" : "diagnostic";
}
