/**
 * J9 fixtures shared by the host-core store proof and the `@pe/host` door proof: a native
 * `RehearsalOutcome` as `lp/native-revit` writes it (field names per the generated catalog).
 */

/** The J1 Chadds `EX 1` consequence: one exhaust system read inside the trial. */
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

/** A confirmed in-place rehearsal with certain restoration; `over` replaces any field. */
export const rehearsalOutcome = (
  bound: {
    readonly run: string;
    readonly recipeSha256: string;
    readonly alternative: { readonly id: string; readonly revision: number };
    readonly documentKey: string;
    readonly openingFence: { incarnationId: string; openId: string; keyEpoch: number };
    readonly createdUniqueIds: ReadonlyArray<string>;
    /** The same created elements' ElementIds, as Revit observed them; none by default. */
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
