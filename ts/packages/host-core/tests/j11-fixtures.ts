import type { PlacementBuild } from "@pe/host-contracts/generated";

export const PLACEMENT_REPORT =
  "VERDICT: clear.\nCOMMITTED. Export evidence via ExportPlan()/ExportIso().";
export const converted = (documentKey: string): PlacementBuild.Res.Response => ({
  documentKey,
  action: "convert",
  mode: "manual",
  state: "converted",
  generation: "5fd7c190-a139-49c7-a1ba-b5b0d7b6e4a0",
  checkedGeneration: "5fd7c190-a139-49c7-a1ba-b5b0d7b6e4a0",
  kept: false,
  replaceable: true,
  draftRetained: false,
  residueCount: 0,
  failureKind: "none",
  reason: null,
  blocker: null,
  targetRecheck: {
    passed: true,
    documentKey,
    documentMatched: true,
    levelResolved: true,
    systemResolved: true,
    checkedTerminals: [
      {
        elementId: 55,
        uniqueId: "terminal-55",
        exists: true,
        hasHvacConnector: true,
        connectorConnected: false,
        systemCompatible: true,
      },
    ],
  },
  jointsVerified: true,
  clearanceVerified: true,
  placedElementIds: [321, 322],
  placedUniqueIds: ["duct-321", "elbow-322"],
  report: PLACEMENT_REPORT,
});
