/**
 * `decision.compare` (MAP J10, ADR 0075): two design sides compared by actual values, never by a
 * banner. Each side is ONE explicit selection (a History point, an alternative revision, or live),
 * resolved by the host's one selection owner (`compareDecisions` in `@pe/host-core/selection`), the
 * same owner the web Compare view and Pea call. A side never borrows another's state: a point or an
 * alternative is never answered from live Work, and a missing input is a gap on that side.
 */
import { z } from "zod";
import { workPathSchema } from "./command.ts";
import { documentKeySchema } from "./document-key.ts";
import { jsonValue } from "./places.ts";
import { workKeySchema } from "./route-state.ts";
import { spacePinReadSchema } from "./space-pin.ts";

const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/);

/** One J2 selection: what a side reads. */
export const compareSideSchema = z.discriminatedUnion("kind", [
  /** An immutable History point (`?at=`): its captured Work, its sealed evidence and pins. */
  z.strictObject({ kind: z.literal("point"), pointId: z.string().min(1) }),
  /** A named alternative at one exact revision (the latest when omitted). */
  z.strictObject({
    kind: z.literal("alternative"),
    alternativeId: z.uuid(),
    revision: z.int().nonnegative().optional(),
  }),
  /** Today: live Work at its current revisions and the newest observed Space state. */
  z.strictObject({ kind: z.literal("live"), document: documentKeySchema.optional() }),
]);
export type CompareSide = z.infer<typeof compareSideSchema>;

const spaceQuestionKinds = [
  "route",
  "clearance",
  "containment",
  "corridor",
  "census",
  "slice",
  "probe",
  "sweep",
  "scene",
] as const;
/** `space.query`'s question, answered offline on each side (Pe.Space validates the payload). */
export const compareQuestionSchema = z.strictObject({
  kind: z.enum(spaceQuestionKinds),
  proposalExclusions: z.array(z.string()).optional(),
  route: z.unknown().optional(),
  clearance: z.unknown().optional(),
  containment: z.unknown().optional(),
  corridor: z.unknown().optional(),
  census: z.unknown().optional(),
  slice: z.unknown().optional(),
  probe: z.unknown().optional(),
  sweep: z.unknown().optional(),
  scene: z.unknown().optional(),
});

export const decisionCompareRequestSchema = z.strictObject({
  /** The document both sides belong to; a point or alternative of another refuses (409). */
  document: documentKeySchema,
  left: compareSideSchema,
  right: compareSideSchema,
  question: compareQuestionSchema.optional(),
});
export type DecisionCompareRequest = z.infer<typeof decisionCompareRequestSchema>;

/** One Work document exactly as the side holds it. */
const sideWorkSchema = z.strictObject({
  key: workKeySchema,
  /** The live or captured Work revision; null for an alternative's own staged document. */
  revision: z.int().nonnegative().nullable(),
  sha256: sha256Schema,
  doc: jsonValue,
});

/** One kept rehearsal of an alternative revision, as `RehearsalOutcomes` holds it. */
const sideRehearsalSchema = z.strictObject({
  run: z.uuid(),
  state: z.enum(["confirmed", "cancelled", "refused", "incident"]),
  claimed: z.enum(["confirmed", "cancelled", "refused", "incident"]),
  reason: z.string().nullable(),
  method: z.enum(["in-place", "detached-worker"]).nullable(),
  recipeSha256: sha256Schema,
  systems: z.array(z.unknown()),
  restorationConfirmed: z.boolean(),
  observationId: sha256Schema.nullable(),
  recordedMs: z.int().nonnegative(),
  /** This run is the revision's answer (its newest confirmed run). */
  answering: z.boolean(),
});

const sideGapSchema = z.strictObject({ subject: z.string(), reason: z.string() });

const sideSchema = z.strictObject({
  selection: compareSideSchema,
  /** "History point …", "Alternative B r2", "Live". */
  label: z.string(),
  /** `rehearsed`: an alternative revision Revit confirmed; `proposed`: one it never checked. */
  origin: z.enum(["observed", "proposed", "rehearsed"]),
  document: documentKeySchema,
  pointId: z.string().nullable(),
  alternative: z
    .strictObject({
      id: z.uuid(),
      name: z.string(),
      revision: z.int().nonnegative(),
      latest: z.int().nonnegative(),
      basePointId: z.string(),
    })
    .nullable(),
  /** The Space model state the side's evidence belongs to; null when none is attested. */
  basisId: z.string().nullable(),
  /** When the side was sealed, revised or (live) read. */
  atMs: z.int().nonnegative(),
  gaps: z.array(sideGapSchema),
});

/** `space.query`'s own result, as that operation returns it on this side (answer or named gap). */
const spatialAnswerSchema = z.looseObject({
  kind: z.enum(spaceQuestionKinds),
  status: z.enum(["answered", "gap"]),
  liveSession: z.null(),
  provenance: z.unknown(),
  gap: z.unknown(),
  answer: z.unknown(),
  selection: z.unknown(),
});

const compareViewSchema = z.strictObject({
  side: sideSchema,
  work: z.array(sideWorkSchema),
  /** Kept crossing pins with their host-derived measurement and any unreadable evidence. */
  pins: z.array(spacePinReadSchema),
  /** An alternative side's kept rehearsals, newest first; empty for any other side. */
  rehearsals: z.array(sideRehearsalSchema),
  /** The question asked offline on this side; null when none was asked. */
  spatialAnswer: spatialAnswerSchema.nullable(),
});
export type DecisionCompareView = z.infer<typeof compareViewSchema>;

const workChangeSchema = z.strictObject({
  key: workKeySchema,
  presence: z.enum(["both", "left", "right"]),
  added: z.array(z.strictObject({ path: workPathSchema, right: jsonValue })),
  removed: z.array(z.strictObject({ path: workPathSchema, left: jsonValue })),
  changed: z.array(z.strictObject({ path: workPathSchema, left: jsonValue, right: jsonValue })),
});
export type WorkChange = z.infer<typeof workChangeSchema>;

/** A pin's verdict, a rehearsal's standing or the spatial answer, each side as measured. */
const measurementChangeSchema = z.strictObject({
  kind: z.enum(["pin", "rehearsal", "spatial"]),
  /** The pin id, `rehearsal`, or the question kind. */
  subject: z.string(),
  left: jsonValue.nullable(),
  right: jsonValue.nullable(),
  changed: z.boolean(),
});
export type MeasurementChange = z.infer<typeof measurementChangeSchema>;

export const decisionCompareResultSchema = z.strictObject({
  document: documentKeySchema,
  left: compareViewSchema,
  right: compareViewSchema,
  diff: z.strictObject({
    workChanges: z.array(workChangeSchema),
    measurementChanges: z.array(measurementChangeSchema),
  }),
});
export type DecisionCompareResult = z.infer<typeof decisionCompareResultSchema>;
