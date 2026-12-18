/**
 * Design alternatives and canonical targets (ADR 0075, J6). A named alternative forks related Work
 * from one immutable History point with an explicit design parent. Every view that shows a
 * parameter value resolves it to one canonical target and stages it through one Work owner
 * (`parameter-values`); a cached schedule reading only says where a value came from.
 */
import { z } from "zod";
import { workPathSchema } from "./command.ts";
import { documentKeySchema, type DocumentKey } from "./document-key.ts";
import { canonicalRouteInput } from "./route-doc.ts";
import { bindWork, workKeySchema } from "./route-state.ts";
import { measuredValueSchema } from "./schedule-grid-data.ts";

const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/);

/** Spatial edits exist only in the Work of a design alternative revision. */
export const SPACE_PROPOSALS_ROUTE = "space-proposals";

/* ── Canonical targets ─────────────────────────────────────────────────────────────────────── */

/** The one Work owner of staged parameter values: every view stages through it, once per target. */
export const PARAMETER_VALUES_ROUTE = "parameter-values";
export const parameterValuesWork = (document: DocumentKey) =>
  bindWork(PARAMETER_VALUES_ROUTE, document);

/**
 * What one value edit writes: an element's own parameter, or its type's (every instance of the type
 * moves). `stableTargetId` is the owner's Revit UniqueId; `parameterId` the document's parameter id.
 */
export const canonicalTargetSchema = z
  .strictObject({
    ownerKind: z.enum(["element", "element-type"]),
    stableTargetId: z.string().min(1),
    parameterId: z.int(),
    scope: z.enum(["instance", "type"]),
  })
  .refine((t) => (t.ownerKind === "element-type") === (t.scope === "type"), {
    message: "A type parameter is owned by its type; an instance parameter by its element",
    path: ["scope"],
  });
export type CanonicalTarget = z.infer<typeof canonicalTargetSchema>;

/** The one spelling of a target, used as its key in `parameter-values` Work. */
export const canonicalTargetKey = (target: CanonicalTarget): string =>
  canonicalRouteInput([target.ownerKind, target.stableTargetId, target.parameterId, target.scope]);

const parameterValueSchema = z.union([z.string(), measuredValueSchema.strict()]);

/** One cell of one retained schedule reading: evidence of where a value was seen. */
const viewCellSchema = z.strictObject({
  reading: sha256Schema,
  row: z.int().nonnegative(),
  column: z.int().nonnegative(),
});
export type ViewCell = z.infer<typeof viewCellSchema>;

const targetRefusalCodeSchema = z.enum([
  "reading-unavailable",
  "document-mismatch",
  "unknown-cell",
  "calculated",
  "combined",
  "non-standard-display",
  "parameter-missing",
  "read-only",
  "grouped-varies",
  "no-target",
]);

/** Where one canonical target shows in one view, and the elements that cell's value stands for. */
const targetOccurrenceSchema = z.strictObject({
  reading: sha256Schema,
  scheduleName: z.string(),
  row: z.int(),
  column: z.int(),
  elementIds: z.array(z.int()),
  displayValue: z.string().nullable(),
});

const targetMatchSchema = z.strictObject({
  kind: z.literal("target"),
  cell: viewCellSchema,
  target: canonicalTargetSchema,
  name: z.string().nullable(),
  /** What the reading showed: provenance, never a staged value. */
  seen: z.strictObject({ rawValue: z.string().nullable(), displayValue: z.string().nullable() }),
  occurrences: z.array(targetOccurrenceSchema),
  /** Every element the target's value stands for, across the views asked. */
  affected: z.array(z.int()),
});
const targetRefusalSchema = z.strictObject({
  kind: z.literal("refused"),
  cell: viewCellSchema,
  code: targetRefusalCodeSchema,
  message: z.string(),
});
const targetResolutionSchema = z.discriminatedUnion("kind", [
  targetMatchSchema,
  targetRefusalSchema,
]);
export type TargetResolution = z.infer<typeof targetResolutionSchema>;

export const targetsResolveRequestSchema = z.strictObject({
  document: documentKeySchema,
  cells: z.array(viewCellSchema).min(1).max(64),
  /** Further views (readings) to find each target in; the cells' own readings always count. */
  views: z.array(sha256Schema).max(32).default([]),
});
export const targetsResolveResultSchema = z.strictObject({
  resolutions: z.array(targetResolutionSchema),
});

/** Where one staged value goes: live Work, or one exact revision of an alternative. */
const stageIntoSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("live"), expectedRevision: z.int().nonnegative() }),
  z.strictObject({
    kind: z.literal("alternative"),
    alternativeId: z.uuid(),
    expectedRevision: z.int().nonnegative(),
  }),
]);
export const targetsStageRequestSchema = z.strictObject({
  document: documentKeySchema,
  cell: viewCellSchema,
  /** Null withdraws the staged value. */
  value: parameterValueSchema.nullable(),
  into: stageIntoSchema,
});
/** A refused cell answers 409 `target.refused` with `details: { resolution }` (the refusal). */
export const targetsStageResultSchema = z.strictObject({
  resolution: targetMatchSchema,
  /** The Work revision written (live), or the alternative's new revision. */
  revision: z.int().nonnegative(),
});

/* ── Alternatives ──────────────────────────────────────────────────────────────────────────── */

const workContentSchema = z.strictObject({
  key: workKeySchema,
  sha256: sha256Schema,
  sizeBytes: z.int().nonnegative(),
});
/** Evidence an alternative keeps durably beside its Work, by content. */
export const alternativeEvidenceSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("schedule-reading"),
    id: sha256Schema,
    sha256: sha256Schema,
    sizeBytes: z.int().nonnegative(),
  }),
  z.strictObject({
    kind: z.literal("space-pin"),
    id: z.uuid(),
    sha256: sha256Schema,
    sizeBytes: z.int().nonnegative(),
  }),
]);

const alternativeRefSchema = z.strictObject({
  alternativeId: z.uuid(),
  revision: z.int().nonnegative(),
});

const liveRevisionSchema = z.strictObject({ key: workKeySchema, revision: z.int() });
const skippedProposal = z.strictObject({
  id: z.string().min(1),
  reason: z.literal("spatial-proposal"),
});
const publishedWork = z.tuple([liveRevisionSchema], liveRevisionSchema);
const adopted = z.strictObject({
  kind: z.literal("adopted"),
  published: publishedWork,
  skipped: z.tuple([]),
});
const mixed = z.strictObject({
  kind: z.literal("adopted-with-skips"),
  published: publishedWork,
  skipped: z.tuple([skippedProposal], skippedProposal),
});
const recorded = { revision: z.int().nonnegative(), atMs: z.int().nonnegative() };
/** Only actual Work publications appear in the alternative's history. */
export const adoptionRecordSchema = z.discriminatedUnion("kind", [
  adopted.extend(recorded),
  mixed.extend(recorded),
]);
export const adoptedSchema = z.discriminatedUnion("kind", [
  adopted.extend({ alternative: alternativeRefSchema }),
  mixed.extend({ alternative: alternativeRefSchema }),
  z.strictObject({
    kind: z.literal("nothing-to-adopt"),
    alternative: alternativeRefSchema,
    published: z.tuple([]),
    skipped: z.array(skippedProposal),
  }),
]);

const alternativeSummarySchema = z.strictObject({
  document: documentKeySchema,
  alternativeId: z.uuid(),
  name: z.string(),
  /** This revision; revision 0 is the fork itself. */
  revision: z.int().nonnegative(),
  latest: z.int().nonnegative(),
  basePointId: z.string().min(1),
  /** The design parent it forked from; null when it forked from the point alone. */
  parent: alternativeRefSchema.nullable(),
  createdAtMs: z.int().nonnegative(),
  atMs: z.int().nonnegative(),
  work: z.array(workContentSchema),
  evidence: z.array(alternativeEvidenceSchema),
  adoptions: z.array(adoptionRecordSchema),
});

export const alternativeViewSchema = alternativeSummarySchema.extend({
  docs: z.array(z.strictObject({ key: workKeySchema, doc: z.json() })),
  /** The point Work adoption compares against, by exact revision and content. */
  base: z.array(workContentSchema.extend({ revision: z.int().nonnegative() })),
  gaps: z.array(z.strictObject({ subject: z.string(), reason: z.enum(["missing", "corrupt"]) })),
});

export const alternativeForkRequestSchema = z.strictObject({
  document: documentKeySchema,
  point: z.string().min(1),
  name: z.string().trim().min(1).max(120),
  parent: alternativeRefSchema.optional(),
  /** Schedule readings to keep as this alternative's evidence, beyond the cache's lifetime. */
  readings: z.array(sha256Schema).max(32).default([]),
  /** Crossing pins to keep with it. */
  pins: z.array(z.uuid()).max(64).default([]),
});
export const alternativeWorkRequestSchema = z.strictObject({
  expectedRevision: z.int().nonnegative(),
  /** Whole documents, one per Work; bound to the alternative's document. */
  work: z
    .array(z.strictObject({ key: workKeySchema, doc: z.json() }))
    .min(1)
    .max(64)
    .describe(
      `Stage whole Work documents at this revision. For spatial edits use route ${SPACE_PROPOSALS_ROUTE}, binding document, target the document key and doc { edits: [...] }. An empty edits array withdraws the proposals.`,
    ),
});

/** A slot's value on one side of a comparison: absent is never spelled as `null`. */
const adoptionSlotSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("absent") }),
  z.strictObject({ kind: z.literal("value"), value: z.json() }),
]);

const adoptionConflictSchema = z.strictObject({
  work: workKeySchema,
  path: workPathSchema,
  /** Present when the Work is `parameter-values`: the one target both sides changed. */
  target: canonicalTargetSchema.nullable(),
  base: adoptionSlotSchema,
  chosen: adoptionSlotSchema,
  current: adoptionSlotSchema,
  occurrences: z.array(targetOccurrenceSchema),
  affected: z.array(z.int()),
});

const adoptionResolutionSchema = z.strictObject({
  work: workKeySchema,
  path: workPathSchema,
  /** The current value the resolver decided against; a live value that moved since conflicts again. */
  current: adoptionSlotSchema,
  take: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("chosen") }),
    z.strictObject({ kind: z.literal("current") }),
    z.strictObject({ kind: z.literal("value"), value: adoptionSlotSchema }),
  ]),
});

export const alternativeAdoptRequestSchema = z.strictObject({
  expectedRevision: z.int().nonnegative(),
  /** Readings that show conflicting targets, so a conflict names every affected element. */
  views: z.array(sha256Schema).max(32).default([]),
  resolutions: z.array(adoptionResolutionSchema).max(512).default([]),
});

/** `details` of the 409 `alternative.conflicts` error: live Work as compared; nothing was written. */
export const adoptionConflictsSchema = z.strictObject({
  kind: z.literal("conflicts"),
  alternative: alternativeRefSchema,
  live: z.array(liveRevisionSchema),
  conflicts: z.array(adoptionConflictSchema),
});

export const alternativeListSchema = z.strictObject({
  alternatives: z.array(alternativeSummarySchema),
});
