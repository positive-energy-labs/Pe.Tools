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
  /** Never answered: the host keeps it. */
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
    withheld: ["properties/region"],
  },
];
