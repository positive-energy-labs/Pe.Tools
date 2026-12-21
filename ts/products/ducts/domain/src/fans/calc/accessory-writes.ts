import type { DuctsApplyInput } from "@pe/ducts-contract/duct-systems/ducts";
import type { CalcSnapshot } from "./build.ts";
import type { Calc } from "./types.ts";

export function accessoryWrites(
  snapshot: CalcSnapshot,
  sheet: Calc,
): DuctsApplyInput["components"] {
  const accessories = new Set(
    snapshot.nodes.filter((n) => n.kind === "accessory").map((n) => n.id),
  );
  return sheet.fittings
    .flatMap((f) =>
      f.elementId != null && accessories.has(f.elementId) && f.lossInWg != null && !f.unpriced
        ? [{ id: f.elementId, inWg: f.lossInWg, source: f.derivation ?? f.table }]
        : [],
    )
    .sort((a, b) => a.id - b.id);
}
