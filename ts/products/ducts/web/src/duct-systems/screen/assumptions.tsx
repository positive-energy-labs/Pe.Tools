import { cellPatches, type RouteStatePatch } from "@pe/host-contracts/agent";
import { type DuctAssumption } from "@pe/ducts-contract/system-work";
import { type DuctsDesign } from "@pe/ducts-contract/duct-systems/ducts";
import { rulingRung, type RulingSegment } from "@pe/ducts-domain/rulings";
import type { DuctSnapshot } from "@pe/ducts-domain/types";

type Verdict = Extract<DuctAssumption, { kind: "verdict" }>["verdict"];

export const rulingPatches = (
  doc: DuctsDesign | null,
  store: DuctSnapshot["store"],
  segment: RulingSegment,
  key: string,
  choice: string | null,
): RouteStatePatch[] => {
  const rung = rulingRung(store, segment, key, choice);
  const cell = (doc?.[segment] as Record<string, object> | undefined)?.[key] ?? {};
  return cellPatches(
    [segment],
    key,
    cell,
    rung === "unstage" ? { kind: "clear" } : { kind: "set", rung },
  );
};

export const verdictPatches = (
  doc: DuctsDesign | null,
  issueId: string,
  choice: Verdict | "unset",
  store: DuctSnapshot["store"] = null,
): RouteStatePatch[] =>
  rulingPatches(doc, store, "assumptions", issueId, choice === "unset" ? null : choice);
