import { cellPatches, type DecisionsReading, type RouteStatePatch } from "@pe/host-contracts/agent";
import { type DuctsDesign } from "@pe/ducts-contract/duct-systems/ducts";
import { recordedRulings, type RulingSegment } from "@pe/ducts-domain/rulings";

export const rulingPatches = (
  doc: DuctsDesign | null,
  decisions: DecisionsReading | null,
  segment: RulingSegment,
  key: string,
  choice: "capped" | "connect" | "ignore" | "fan" | "passive" | null,
): RouteStatePatch[] => {
  const held =
    recordedRulings(decisions).find((row) => row.segment === segment && row.key === key)?.value ??
    null;
  const rung =
    choice === null
      ? { delete: true as const }
      : { value: segment === "roles" ? { role: choice } : { kind: "verdict", verdict: choice } };
  return cellPatches(
    [segment],
    key,
    doc?.[segment][key] ?? {},
    choice === held ? { kind: "clear" } : { kind: "set", rung },
  );
};
