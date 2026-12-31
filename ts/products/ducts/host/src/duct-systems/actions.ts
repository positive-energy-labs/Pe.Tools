import { Effect } from "effect";
import { product as ductSystems } from "@pe/ducts/product/duct-systems";
import { ductWriteEvidence } from "@pe/ducts/domain/write-evidence";

import { healPlan, healRequestGroup } from "@pe/ducts/domain/heal";
import { fanOf } from "@pe/ducts/domain/duct-systems/action-targets";

import { nativeRequestSchema, nativeResponseSchema } from "@pe/host-contracts/native-schemas";
import { Refused } from "@pe/host-core";
import { productDecode, productRefusal } from "@pe/host-internal/product-command";

import {
  ductActionBody,
  type DuctActionPreparation,
  type ReadSnapshot,
} from "../action-runtime.ts";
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

const prepareHeal = Effect.fn("Ducts.prepareHeal")(function* ({
  intent,
  snapshot,
  design,
  decisions,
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
  return {
    input: { groups },
    dependencies: { snapshot: ductWriteEvidence(snapshot), decisions: decisions?.decisions },
  };
});
const prepareFanAssignment = Effect.fn("Ducts.prepareFanAssignment")(function* ({
  flow,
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
    input: { ...intent.fan, slots: { ...snapshot.slots, ...flow?.slots } },
    dependencies: ductWriteEvidence(snapshot),
  };
});

export const heal = ductActionBody(
  {
    ruled: true,
    snapshot: (intent, read) => healSnapshot(intent.groups ?? [], read),
    derive: prepareHeal,
    entry: {
      key: "ducts.heal",
      verify: Effect.fn("Ducts.verifyHeal")(function* (input: unknown, value: unknown) {
        const expected = yield* productDecode(nativeRequestSchema("ducts.heal"), input);
        const actual = yield* productDecode(nativeResponseSchema("ducts.heal"), value);
        if (
          actual.previewOnly ||
          actual.counts.refused ||
          actual.counts.healed !== expected.groups.reduce((n, g) => n + g.items.length, 0) ||
          actual.groups.length !== expected.groups.length ||
          expected.groups.some((group, index) => {
            const row = actual.groups[index];
            return (
              row?.group !== group.group ||
              row.outcome !== "healed" ||
              row.items.length !== group.items.length ||
              group.items.some(
                ({ key, kind }, i) =>
                  row.items[i]?.key !== key ||
                  row.items[i]?.kind !== kind ||
                  row.items[i]?.outcome !== "healed",
              )
            );
          })
        )
          return yield* new Refused({
            next: { kind: "again" },
            problem: "step.unknown",
            status: 409,
            message:
              "Revit did not confirm every reviewed repair. Inspect the per-item result before staging again.",
            result: value,
          });
      }),
      intentPath: ["writeIntent"],
      refusePlan: null,
      proof: () => "heal",
    },
  },
  ductSystems.tool,
);

export const assignFan = ductActionBody(
  {
    ruled: true,
    snapshot: (intent, read) =>
      intent.fan
        ? read({ kind: "systems", systemIds: [intent.fan.systemId] })
        : Effect.fail(productRefusal("Stage writeIntent.fan before assigning a fan")),
    derive: prepareFanAssignment,
    entry: {
      key: "ducts.assign-fan",
      verify: Effect.fn("Ducts.verifyAssignFan")(function* (input: unknown, value: unknown) {
        const expected = yield* productDecode(nativeRequestSchema("ducts.assign-fan"), input);
        const actual = yield* productDecode(nativeResponseSchema("ducts.assign-fan"), value);
        if (
          actual.previewOnly ||
          actual.outcome !== "assigned" ||
          actual.systemId !== expected.systemId ||
          actual.unitId !== expected.unitId ||
          (actual.after != null &&
            (actual.after.id !== expected.systemId ||
              actual.after.baseEquipmentId !== expected.unitId))
        )
          return yield* new Refused({
            next: { kind: "again" },
            problem: actual.outcome === "refused" ? "native.refused" : "step.unknown",
            status: 409,
            message:
              actual.reason?.trim() ||
              "Revit did not confirm the reviewed fan assignment. Inspect the result before staging again.",
            result: value,
          });
      }),
      refusePlan: null,
    },
  },
  ductSystems.tool,
);
