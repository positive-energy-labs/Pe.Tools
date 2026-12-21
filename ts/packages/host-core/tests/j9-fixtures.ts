const EX1_SYSTEM = {
  id: 10163824,
  name: "EX 1",
  classification: "ExhaustAir",
  isWellConnected: false,
  baseEquipmentId: 9668311,
  baseEquipmentConnector: 0,
  criticalPathLossInWg: 0,
  criticalPath: [],
  sections: [{ number: 1, flowCfm: 444, totalPressureLossInWg: 0.05, elementIds: [11620957] }],
};

export const rehearsalOutcome = (
  bound: {
    readonly run: string;
    readonly recipeSha256: string;
    readonly alternative: { readonly id: string; readonly revision: number };
    readonly documentKey: string;
    readonly openingFence: { incarnationId: string; openId: string; keyEpoch: number };
    readonly createdUniqueIds: ReadonlyArray<string>;
    readonly createdElementIds?: ReadonlyArray<number>;
  },
  over: Record<string, unknown> = {},
) => ({
  ...bound,
  createdUniqueIds: [...bound.createdUniqueIds],
  createdElementIds: [...(bound.createdElementIds ?? [])],
  method: "in-place",
  state: "confirmed",
  route: { kind: "in-place", method: "in-place", reason: "none" },
  restoration: {
    opened: true,
    revisionBefore: 3,
    revisionAfter: 7,
    opaque: true,
    rollbackSucceeded: true,
    confirmed: true,
    residue: [],
    checksPerformed: [
      "rollback-status",
      "document-not-modifiable",
      "added-absent",
      "deleted-present",
      "modified-element-geometry",
    ],
  },
  systems: [EX1_SYSTEM],
  region: null,
  ...over,
});
