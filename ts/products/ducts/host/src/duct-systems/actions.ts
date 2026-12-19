import { Effect } from "effect";
import { product as ductSystems } from "@pe/ducts-contract/product/duct-systems";
import { ductWriteEvidence } from "@pe/ducts-domain/write-evidence";

import { healPlan, healRequestGroup } from "@pe/ducts-domain/heal";
import { fanOf } from "@pe/ducts-domain/duct-systems/action-targets";

import { productRefusal } from "@pe/host-internal/product-command";

import type { DuctsHeal } from "@pe/host-contracts/generated";

import {
  ductActionBody,
  type DuctActionPreparation,
  type ReadSnapshot,
} from "../action-runtime.ts";
/** Resolve group seeds through metadata, then read only their systems' complete geometry. */
const healSnapshot = Effect.fn("Ducts.healSnapshot")(function* (
  groups: readonly string[],
  read: ReadSnapshot,
) {
  const ids = groups.map((group) => Number(/^g([1-9]\d*)$/.exec(group)?.[1]));
  if (!ids.length || ids.some((id) => !Number.isSafeInteger(id) || id <= 0))
    return yield* productRefusal("Stage valid writeIntent.groups before healing");
  const seeds = yield* read({ kind: "ids", ids });
  const names = new Set(
    [...seeds.nodes, ...seeds.segments].map((item) => item.systemName).filter(Boolean),
  );
  const roster = yield* read({ kind: "roster" });
  const systemIds = roster.systems
    .filter((system) => names.has(system.name))
    .map((system) => system.id);
  if (!systemIds.length)
    return yield* productRefusal(
      "These groups have no scoped Revit system; read and repair their disconnected geometry first",
    );
  return yield* read({ kind: "systems", systemIds });
});

/** Only a fully confirmed heal consumes its intent; partial/refused/preview results remain editable. */
function healedCellPaths(
  input: Record<string, unknown>,
  value: DuctsHeal.Res.Response,
): string[][] {
  if (value.previewOnly) return [];
  const requested = input.groups as DuctsHeal.Req.DuctHealGroup[];
  return requested?.length &&
    requested.every((group) => {
      const result = value.groups.find((item) => item.group === group.group);
      return (
        result?.outcome === "healed" &&
        group.items.length > 0 &&
        group.items.every((item) =>
          result.items.some((outcome) => outcome.key === item.key && outcome.outcome === "healed"),
        )
      );
    })
    ? [["writeIntent"]]
    : [];
}

const prepareHeal = Effect.fn("Ducts.prepareHeal")(function* ({
  intent,
  snapshot,
  design,
}: DuctActionPreparation) {
  if (!intent.groups?.length)
    return yield* productRefusal("Stage writeIntent.groups in Work before healing");
  const plan = healPlan(snapshot, design);
  const groups = yield* Effect.forEach(intent.groups, (group) => {
    const found = plan.groups.find((item) => item.group === group);
    return found
      ? Effect.succeed(healRequestGroup(found))
      : Effect.fail(productRefusal(`Group ${group} has nothing to heal`));
  });
  // Every element an item names (`<elementId>:<connector>`): DuctHealer.TargetElementIds guards the same set.
  const written = groups.flatMap((g) =>
    g.items.flatMap((i) =>
      [i.end, i.other].flatMap((key) => (key ? [Number(key.split(":")[0])] : [])),
    ),
  );
  return { input: { groups }, dependencies: ductWriteEvidence(snapshot), written };
});
const prepareFanAssignment = Effect.fn("Ducts.prepareFanAssignment")(function* ({
  intent,
  snapshot,
}: DuctActionPreparation) {
  if (!intent.fan)
    return yield* productRefusal("Stage writeIntent.fan in Work before assigning a fan");
  yield* Effect.try({
    try: () => fanOf(snapshot, intent.fan!),
    catch: (error) => productRefusal(error instanceof Error ? error.message : String(error)),
  });
  return {
    input: intent.fan,
    dependencies: ductWriteEvidence(snapshot),
    written: [intent.fan.systemId, intent.fan.unitId],
  };
});

export const heal = ductActionBody(
  {
    snapshot: (intent, read) => healSnapshot(intent.groups ?? [], read),
    derive: prepareHeal,
    entry: {
      key: "ducts.heal",
      native: "ducts.heal.preview",
      rehearsalPlan: "ducts.plan-heal",
      intentPath: ["writeIntent"],
      refusePlan: null,
      retires: (input, value) => healedCellPaths(input, value as DuctsHeal.Res.Response),
    },
  },
  ductSystems.tool,
);

export const assignFan = ductActionBody(
  {
    snapshot: (intent, read) =>
      intent.fan
        ? read({ kind: "systems", systemIds: [intent.fan.systemId] })
        : Effect.fail(productRefusal("Stage writeIntent.fan before assigning a fan")),
    derive: prepareFanAssignment,
    entry: {
      key: "ducts.assign-fan",
      native: "ducts.assign-fan.preview",
      rehearsalPlan: "ducts.plan-assign-fan",
      refusePlan: null,
      retires: () => [],
    },
  },
  ductSystems.tool,
);
