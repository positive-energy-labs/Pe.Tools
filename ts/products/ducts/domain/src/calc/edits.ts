import { criteriaCellOf } from "@pe/ducts-contract/duct-inputs";
import type { DuctsCalcEdits } from "@pe/ducts-contract/duct-inputs";
import type { RouteStatePatch } from "@pe/host-contracts/agent/route-state";
import type { CalcSnapshot } from "../input-snapshot.ts";
import { END_KEY, FITTING_DROP_CELL, JOIN_KEY } from "./inputs.ts";

const EDIT_SEGMENTS = { kinds: "kinds", tables: "rules", assignments: "ruleAssignments" } as const;

export function editPatches(
  edits: DuctsCalcEdits,
  snapshot: Pick<CalcSnapshot, "nodes" | "segments">,
): RouteStatePatch[] {
  const elements = new Map([...snapshot.nodes, ...snapshot.segments].map((e) => [e.id, e]));
  const patches: RouteStatePatch[] = [];
  for (const [field, segment] of Object.entries(EDIT_SEGMENTS) as [
    keyof typeof EDIT_SEGMENTS,
    string,
  ][]) {
    for (const [key, value] of Object.entries(edits[field] ?? {}))
      patches.push(
        value === null
          ? { path: [segment, key] }
          : {
              path: [segment, key, "edit"],
              value: { value },
            },
      );
  }
  for (const [key, value] of Object.entries(edits.criteria ?? {})) {
    const sides =
      value !== null && typeof value === "object"
        ? Object.entries(value)
        : [[undefined, value] as const];
    for (const [side, n] of sides) {
      const cell = criteriaCellOf(key, side);
      if (!cell || n === undefined) continue;
      patches.push(n === null ? { path: [cell] } : { path: [cell, "edit"], value: { value: n } });
    }
  }
  for (const { pair, verdict } of edits.joins ?? [])
    patches.push(
      verdict === "clear"
        ? { path: ["assumptions", JOIN_KEY(elements, pair), "edit"], value: { delete: true } }
        : {
            path: ["assumptions", JOIN_KEY(elements, pair), "edit"],
            value: {
              value: { kind: "verdict", verdict: verdict === "accept" ? "connect" : "ignore" },
            },
          },
    );
  for (const [key, value] of Object.entries(edits.fittingDrops ?? {}))
    patches.push(
      value === null
        ? { path: ["assumptions", FITTING_DROP_CELL(key)] }
        : {
            path: ["assumptions", FITTING_DROP_CELL(key), "edit"],
            value: { value: { kind: "component-drop", inWg: value.inWg } },
          },
    );
  for (const { end, verdict } of edits.ends ?? [])
    patches.push(
      verdict === "clear"
        ? { path: ["assumptions", END_KEY(elements, end), "edit"], value: { delete: true } }
        : {
            path: ["assumptions", END_KEY(elements, end), "edit"],
            value: { value: { kind: "verdict", verdict: "capped" } },
          },
    );
  return patches;
}
