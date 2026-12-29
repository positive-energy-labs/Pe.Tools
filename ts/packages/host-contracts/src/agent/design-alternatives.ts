import { z } from "zod";
import { sha256Schema, targetOccurrenceSchema } from "../design-alternatives.ts";
import { putBackInput } from "../put-back-input.ts";
import { documentKeySchema, type DocumentKey } from "./document-key.ts";
import {
  PARAMETER_VALUES_ROUTE,
  canonicalTargetKey,
  canonicalTargetSchema,
} from "./canonical-target.ts";
import { draftCellSchema } from "./draft.ts";
import { bindWork } from "./route-state.ts";
import { measuredValueSchema, parameterTargetSchema } from "./schedule-grid-data.ts";

export {
  adoptedSchema,
  adoptionConflictsSchema,
  adoptionRecordSchema,
  alternativeAdoptRequestSchema,
  alternativeAdoptResultSchema,
  alternativeEditRequestSchema,
  alternativeEvidenceSchema,
  alternativeForkRequestSchema,
  alternativeGetRequestSchema,
  alternativeListRequestSchema,
  alternativeListSchema,
  alternativeViewSchema,
  proposalsSchema,
} from "../design-alternatives.ts";

export const SPACE_PROPOSALS_ROUTE = "space-proposals";

export { PARAMETER_VALUES_ROUTE } from "./canonical-target.ts";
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
