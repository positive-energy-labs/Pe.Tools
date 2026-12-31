import { snapshot } from "../../../products/ducts/domain/src/test-fixture.ts";
import type { DuctsHeal } from "@pe/host-contracts/generated";
export const endOf = (id: number) => `open-end:fixture-${id}:9`;
export const network = {
  ...snapshot,
  reach: { complete: true, uncoveredPeers: [] },
  segments: snapshot.segments.map((duct) =>
    duct.id === 1
      ? duct
      : {
          ...duct,
          connectors: [
            ...duct.connectors,
            {
              ...duct.connectors[0]!,
              index: 9,
              kind: "end" as const,
              point: [duct.id * 100, 0, 0],
              facing: [0, 1, 0],
              shape: "round" as const,
              diameterIn: 8,
              flowCfm: 0,
              peer: { kind: "vacant" as const },
            },
          ],
        },
  ),
  systems: snapshot.systems.map((system) => ({ ...system, isWellConnected: true })),
  issues: [3, 5].map((id) => ({
    id: endOf(id),
    kind: "open-end" as const,
    elementId: id,
    connector: 9,
    note: "end 9 is open",
    groupId: "g1",
  })),
};

export const healReply = (
  { groups }: DuctsHeal.Req.Request,
  previewOnly: boolean,
): DuctsHeal.Res.Response => {
  const outcome = previewOnly ? "planned" : "healed";
  const count = groups.flatMap(({ items }) => items).length;
  return {
    previewOnly,
    groups: groups.map(({ group, items }) => ({
      group,
      outcome,
      systemsBefore: [],
      systemsAfter: [],
      items: items.map(({ key, kind }) => ({ key, kind, outcome, created: [], replaced: [] })),
    })),
    counts: { planned: previewOnly ? count : 0, healed: previewOnly ? 0 : count, refused: 0 },
  };
};
