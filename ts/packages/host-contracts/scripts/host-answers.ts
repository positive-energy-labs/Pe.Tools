/**
 * Host operations that own a native operation and answer in their own shape. The native catalog
 * row stays the native-to-host wire under its own key, which no public path names (the host drops
 * it from discovery and refuses it by name); the public row is a host-local operation whose answer
 * schema host-typegen derives from the native one by changing exactly the positions listed, and
 * whose answer type it compiles from that same schema.
 *
 * Departure: host-only native ops use `[Op(Internal = true)]`. It does not apply here: the detached
 * worker reaches the native op through the SDK's `op run`, which (beta.248) has no `--via`, so an
 * internal op would refuse every worker run. What still holds: no public path names the native key.
 * Lift this once the SDK ships `op run --via`.
 *
 * Positions are JSON Pointers into the native response schema, without the leading `#/`. A pointer
 * the native schema no longer holds fails the build: the host must decide the new shape.
 *
 * Every string position of the native answer is classified once (`answer-positions.ts` fails the
 * build otherwise, so a field the native outcome gains fails closed until someone decides it):
 * - element-id: `trial`, `elementOrTrial` and `uniqueIdOrTrial`, re-spelled by their type;
 * - `identity`: never touched (keys, digests, fences, the caller's own names, closed labels);
 * - `freeText`: words Revit wrote, the only strings the exact-token text pass reads.
 * A closed `enum` string needs no class: it can never carry an element id.
 */
export type HostAnswer = {
  /** The public host-local operation. */
  readonly key: string;
  /** The native operation it owns; only its dispatch names it. */
  readonly native: string;
  /** The public answer's type name, in the catalog row and the generated TypeScript. */
  readonly typeName: string;
  /** The public request's type name: the native request, unchanged. */
  readonly requestTypeName: string;
  /** What the host adds to the native description. */
  readonly says: string;
  /** Always an element the run created: a trial identity. */
  readonly trial: readonly string[];
  /** A real ElementId, or a trial identity where the run created that element. */
  readonly elementOrTrial: readonly string[];
  /** A real UniqueId, or a trial identity where the run created that element (string positions). */
  readonly uniqueIdOrTrial: readonly string[];
  /** A string never re-spelled: a key, digest, fence, the caller's own name or a closed label. */
  readonly identity: readonly string[];
  /** Words Revit wrote: the one text pass re-spells an exact created id token in them. */
  readonly freeText: readonly string[];
  /** Never answered: the host keeps it (its whole subtree). */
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
      // Revit's system label and classification; the heal request's own group and item keys.
      "definitions/DuctSystem/properties/name",
      "definitions/DuctSystem/properties/classification",
      // The duct write guard's expectation of a system: its UniqueId and measured-state fingerprint
      // (both null outside a `systems` snapshot read, so null in every rehearsal answer).
      "definitions/DuctSystem/properties/uniqueId",
      "definitions/DuctSystem/properties/state",
      "definitions/DuctHealGroupOutcome/properties/group",
      "definitions/DuctHealGroupOutcome/properties/outcome",
      "definitions/DuctHealOutcome/properties/key",
      "definitions/DuctHealOutcome/properties/kind",
      "definitions/DuctHealOutcome/properties/how",
      "definitions/DuctHealOutcome/properties/outcome",
      "definitions/DuctAssignFanResult/properties/outcome",
      // The draft a convert-current-draft recipe converted: a build citing the run is pinned to it.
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
