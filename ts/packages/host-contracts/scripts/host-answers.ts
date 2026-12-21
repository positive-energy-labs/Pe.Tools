export type HostAnswer = {
  readonly key: string;
  readonly native: string;
  readonly typeName: string;
  readonly requestTypeName: string;
  readonly says: string;
  readonly trial: readonly string[];
  readonly elementOrTrial: readonly string[];
  readonly uniqueIdOrTrial: readonly string[];
  readonly identity: readonly string[];
  readonly freeText: readonly string[];
  readonly withheld: readonly string[];
};

export const hostAnswers: readonly HostAnswer[] = [
  {
    key: "rehearsal.run",
    native: "rehearsal.native-run",
    typeName: "RehearsalAnswer",
    requestTypeName: "RehearsalRunRequest",
    says: "The host binds the run, keeps it, and answers what it stands behind (state, method, reason), never the private region receipt. Every element the rehearsal created answers as trial:<run>:<uniqueId> or trial:<run>:#<elementId>, never a bare Revit id (real writes refuse it); elements that already existed keep their real ids.",
    trial: [
      "properties/createdUniqueIds/items",
      "properties/createdElementIds/items",
      "definitions/DuctHealOutcome/properties/created/items",
    ],
    elementOrTrial: [
      "definitions/DuctSystem/properties/id",
      "definitions/DuctSystem/properties/baseEquipmentId",
      "definitions/DuctSection/properties/elementIds/items",
      "definitions/RehearsalResidue/properties/elementId",
      "definitions/DuctAssignFanResult/properties/systemId",
      "definitions/DuctAssignFanResult/properties/unitId",
    ],
    uniqueIdOrTrial: ["definitions/RehearsalResidue/properties/uniqueId"],
    identity: [
      "properties/run",
      "properties/recipeSha256",
      "properties/documentKey",
      "definitions/RehearsalAlternativeRef/properties/id",
      "definitions/DocumentOpenFence/properties/incarnationId",
      "definitions/DocumentOpenFence/properties/openId",
      "definitions/RehearsalEpoch/properties/run",
      "definitions/RehearsalEpoch/properties/documentKey",
      "definitions/RehearsalEpoch/properties/observedAtUtc",
      "definitions/RehearsalResidue/properties/kind",
      "definitions/RehearsalRestoration/properties/checksPerformed/items",
      "definitions/DuctSystem/properties/name",
      "definitions/DuctSystem/properties/classification",
      "definitions/DuctHealGroupOutcome/properties/group",
      "definitions/DuctHealGroupOutcome/properties/outcome",
      "definitions/DuctHealOutcome/properties/key",
      "definitions/DuctHealOutcome/properties/kind",
      "definitions/DuctHealOutcome/properties/how",
      "definitions/DuctHealOutcome/properties/outcome",
      "definitions/DuctAssignFanResult/properties/outcome",
      "definitions/PlacementDraftIdentity/properties/generation",
      "definitions/PlacementDraftIdentity/properties/digest",
    ],
    freeText: [
      "properties/reason",
      "properties/placementReport",
      "definitions/RehearsalRoute/properties/detail",
      "definitions/RehearsalRestoration/properties/reason",
      "definitions/RehearsalResidue/properties/detail",
      "definitions/DuctHealGroupOutcome/properties/reason",
      "definitions/DuctHealOutcome/properties/reason",
      "definitions/DuctHealOutcome/properties/check",
      "definitions/DuctAssignFanResult/properties/reason",
      "definitions/DuctAssignFanResult/properties/check",
    ],
    withheld: ["properties/region"],
  },
];
