import { z } from "zod";
import { putBackInput } from "../put-back-input.ts";
import { workPathSchema } from "./command.ts";
import { documentKeySchema, type DocumentKey } from "./document-key.ts";
import { canonicalTargetKey, canonicalTargetSchema } from "./canonical-target.ts";
import { draftCellSchema } from "./draft.ts";
import { bindWork, workKeySchema } from "./route-state.ts";
import { measuredValueSchema, parameterTargetSchema } from "./schedule-grid-data.ts";

const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/);

export const SPACE_PROPOSALS_ROUTE = "space-proposals";

export const PARAMETER_VALUES_ROUTE = "parameter-values";
export const parameterValuesWork = (document: DocumentKey) =>
  bindWork(PARAMETER_VALUES_ROUTE, document);

export {
  canonicalTargetKey,
  canonicalTargetSchema,
  type CanonicalTarget,
} from "./canonical-target.ts";

const parameterValueSchema = z.union([z.string(), measuredValueSchema.strict()]);

export const parameterValuesDocSchema = z
  .strictObject({
    putBack: draftCellSchema(putBackInput).optional(),
    targets: z
      .record(
        z.string(),
        draftCellSchema(parameterValueSchema, { deletable: true })
          .safeExtend({
            target: canonicalTargetSchema,
            name: z.string().nullable(),
            observed: parameterTargetSchema.optional(),
          })
          .refine(
            ({ target, observed }) =>
              !observed ||
              (observed.uniqueId === target.stableTargetId &&
                observed.parameterId === target.parameterId &&
                (observed.scope == null || observed.scope === target.scope)),
            {
              path: ["observed"],
              message: "The observation must describe the staged parameter owner",
            },
          ),
      )
      .default({}),
  })
  .superRefine((doc, ctx) => {
    for (const [key, entry] of Object.entries(doc.targets))
      if (key !== canonicalTargetKey(entry.target))
        ctx.addIssue({
          code: "custom",
          path: ["targets", key],
          message: "A staged value is keyed by its canonical target",
        });
  });
export type ParameterValuesDoc = z.infer<typeof parameterValuesDocSchema>;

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
  seen: z.strictObject({ rawValue: z.string().nullable(), displayValue: z.string().nullable() }),
  occurrences: z.array(targetOccurrenceSchema),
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
  views: z.array(sha256Schema).max(32).default([]),
});
export const targetsResolveResultSchema = z.strictObject({
  resolutions: z.array(targetResolutionSchema),
});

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
  value: parameterValueSchema.nullable(),
  into: stageIntoSchema,
});
export const targetsStageResultSchema = z.strictObject({
  resolution: targetMatchSchema,
  revision: z.int().nonnegative(),
});

const workContentSchema = z.strictObject({
  key: workKeySchema,
  sha256: sha256Schema,
  sizeBytes: z.int().nonnegative(),
});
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
  revision: z.int().nonnegative(),
  latest: z.int().nonnegative(),
  basePointId: z.string().min(1),
  parent: alternativeRefSchema.nullable(),
  createdAtMs: z.int().nonnegative(),
  atMs: z.int().nonnegative(),
  work: z.array(workContentSchema),
  evidence: z.array(alternativeEvidenceSchema),
  adoptions: z.array(adoptionRecordSchema),
});

export const alternativeViewSchema = alternativeSummarySchema.extend({
  docs: z.array(z.strictObject({ key: workKeySchema, doc: z.json() })),
  base: z.array(workContentSchema.extend({ revision: z.int().nonnegative() })),
  gaps: z.array(z.strictObject({ subject: z.string(), reason: z.enum(["missing", "corrupt"]) })),
});

export const alternativeForkRequestSchema = z.strictObject({
  document: documentKeySchema,
  point: z.string().min(1),
  name: z.string().trim().min(1).max(120),
  parent: alternativeRefSchema.optional(),
  readings: z.array(sha256Schema).max(32).default([]),
  pins: z.array(z.uuid()).max(64).default([]),
});
export const alternativeWorkRequestSchema = z.strictObject({
  expectedRevision: z.int().nonnegative(),
  work: z
    .array(z.strictObject({ key: workKeySchema, doc: z.json() }))
    .min(1)
    .max(64)
    .describe(
      `Stage whole Work documents at this revision. For spatial edits use route ${SPACE_PROPOSALS_ROUTE}, binding document, target the document key and doc { edits: [...] }. An empty edits array withdraws the proposals.`,
    ),
});

const adoptionSlotSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("absent") }),
  z.strictObject({ kind: z.literal("value"), value: z.json() }),
]);

const adoptionConflictSchema = z.strictObject({
  work: workKeySchema,
  path: workPathSchema,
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
  current: adoptionSlotSchema,
  take: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("chosen") }),
    z.strictObject({ kind: z.literal("current") }),
    z.strictObject({ kind: z.literal("value"), value: adoptionSlotSchema }),
  ]),
});

export const alternativeAdoptRequestSchema = z.strictObject({
  expectedRevision: z.int().nonnegative(),
  views: z.array(sha256Schema).max(32).default([]),
  resolutions: z.array(adoptionResolutionSchema).max(512).default([]),
});

export const adoptionConflictsSchema = z.strictObject({
  kind: z.literal("conflicts"),
  alternative: alternativeRefSchema,
  live: z.array(liveRevisionSchema),
  conflicts: z.array(adoptionConflictSchema),
});

export const alternativeListSchema = z.strictObject({
  alternatives: z.array(alternativeSummarySchema),
});
