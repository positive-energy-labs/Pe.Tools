import type { Neighbour, Hop } from "@pe/ducts-domain/neighbours";
import type { DuctSnapshot } from "@pe/ducts-domain/types";
import type { PaintOf, Tier } from "@pe/web-kernel/scene/types";
import { airTypesOf } from "@pe/ducts-domain/air-types";
import { choice, defineKnobs, num } from "@pe/web-kernel/knobs/knobs";

export const DUCTS_MULTI = defineKnobs("duct-systems", "ts/products/ducts/web/src/selection.ts", {
  selection: {
    stubFt: num("Stub reach (ft)", 10, [0, 50, 1], "refetch"),
    hop: choice<Hop>(
      "Equipment hop",
      "same-classification",
      ["same-classification", "all"],
      "refetch",
    ),
  },
});

export const stubIdsOf = (neighbours: readonly Neighbour[], open: ReadonlySet<number>) =>
  new Set(neighbours.flatMap((n) => n.stub).filter((id) => !open.has(id)));

const MEP_CATEGORIES: ReadonlySet<string> = new Set([
  "Ducts",
  "Duct Fittings",
  "Duct Accessories",
  "Duct Insulations",
  "Duct Linings",
  "Flex Ducts",
  "Air Terminals",
  "Pipes",
  "Pipe Fittings",
  "Pipe Accessories",
  "Pipe Insulations",
  "Flex Pipes",
  "Mechanical Equipment",
  "Mechanical Control Devices",
  "Plumbing Fixtures",
  "Plumbing Equipment",
  "Sprinklers",
  "Cable Trays",
  "Cable Tray Fittings",
  "Conduits",
  "Conduit Fittings",
]);

export function paintOfDucts(
  snapshot: DuctSnapshot,
  opened: ReadonlySet<number>,
  stubs: ReadonlySet<number>,
): PaintOf {
  const types = airTypesOf(snapshot);
  return (instance) => {
    const id = instance.revitId;
    const mep = !instance.focus && MEP_CATEGORIES.has(instance.category);
    const neighbour = id != null && !opened.has(id) && stubs.has(id);
    const tier: Tier | null =
      id != null && opened.has(id) ? "subject" : neighbour || mep ? "stub" : null;
    if (!tier) return undefined;
    const kind = id == null ? "unknown" : (types.get(id) ?? "unknown");
    return neighbour ? { tier, kind, neighbour: true } : { tier, kind };
  };
}
