import { z } from "zod";
import { canonicalRouteInput } from "./canonical-input.ts";
import { canonicalTargetSchema } from "./canonical-target.ts";
import { documentKeySchema } from "./document-key.ts";
import { workKeySchema, workPathSchema } from "./work-key.ts";

export const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/);

export const targetOccurrenceSchema = z.strictObject({
  reading: sha256Schema,
  scheduleName: z.string(),
  row: z.int(),
  column: z.int(),
  elementIds: z.array(z.int()),
  displayValue: z.string().nullable(),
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

const proposalText = z.string().regex(/\S/);
const xyz = z.tuple([z.number(), z.number(), z.number()]);
const length = z.number().positive();
const proposalSubjectSchema = z
  .strictObject({
    placement: z.strictObject({
      hostDocumentKey: documentKeySchema,
      linkUniqueId: proposalText
        .nullish()
        .transform((value) => value ?? undefined)
        .describe("UniqueId of the link instance when the element lives in a link."),
    }),
    uniqueId: proposalText,
  })
  .describe("The existing element, by Revit UniqueId.");
const proposalRunSchema = z.strictObject({
  start: xyz,
  end: xyz,
  profile: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("round"), diameterFt: length }),
    z.strictObject({
      kind: z.literal("rect"),
      widthFt: length,
      heightFt: length,
      up: xyz.describe("Direction of the height, perpendicular to the run; [0,0,1] when level."),
    }),
  ]),
});
const proposalBoxSchema = z.strictObject({
  center: xyz,
  axisX: xyz,
  axisY: xyz,
  axisZ: xyz,
  halfSize: z.tuple([length, length, length]),
});
const proposalShapeSchema = z
  .union([
    z.strictObject({ category: proposalText, run: proposalRunSchema }),
    z.strictObject({ category: proposalText, box: proposalBoxSchema }),
  ])
  .describe("Host internal feet. category is the Revit category name, such as Ducts.");
const proposalEditSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    id: proposalText,
    kind: z.literal("move"),
    subject: proposalSubjectSchema,
    delta: z
      .array(z.number())
      .length(16)
      .describe(
        "Column-major 4x4 rigid motion in feet. A move by dx,dy,dz is [1,0,0,0, 0,1,0,0, 0,0,1,0, dx,dy,dz,1].",
      ),
  }),
  z.strictObject({ id: proposalText, kind: z.literal("remove"), subject: proposalSubjectSchema }),
  z.strictObject({
    id: proposalText,
    kind: z.literal("replace"),
    subject: proposalSubjectSchema,
    shape: proposalShapeSchema,
  }),
  z.strictObject({ id: proposalText, kind: z.literal("add"), shape: proposalShapeSchema }),
]);
export const proposalsSchema = z
  .strictObject({ edits: z.array(proposalEditSchema) })
  .superRefine(({ edits }, ctx) => {
    const ids = new Set<string>();
    const targets = new Set<string>();
    for (const [i, entry] of edits.entries()) {
      if (ids.has(entry.id))
        ctx.addIssue({
          code: "custom",
          path: ["edits", i, "id"],
          message: "Each edit needs a distinct id",
        });
      ids.add(entry.id);
      if (entry.kind === "add") continue;
      const target = canonicalRouteInput(entry.subject);
      if (targets.has(target))
        ctx.addIssue({
          code: "custom",
          path: ["edits", i, "subject"],
          message: "Only one edit may target a placed subject",
        });
      targets.add(target);
    }
  });

const alternativeIdSchema = z
  .uuid()
  .describe("alternativeId from op:alternatives.list or op:alternatives.fork.");
const expectedRevisionSchema = z
  .int()
  .nonnegative()
  .describe("latest from op:alternatives.list or op:alternatives.get. A new fork is 0.");
const retainedReadingsSchema = z.array(sha256Schema).max(32).default([]);

export const alternativeListRequestSchema = z.strictObject({ document: documentKeySchema });
export const alternativeGetRequestSchema = z.strictObject({
  alternativeId: alternativeIdSchema,
  revision: z.int().nonnegative().optional().describe("Omit for the latest."),
});
export const alternativeForkRequestSchema = z.strictObject({
  document: documentKeySchema,
  name: z.string().trim().min(1).max(120).describe("What to call this option."),
  point: z
    .string()
    .min(1)
    .optional()
    .describe(
      'Omit to start from today. To start from an earlier state, pass the target.id of a history-point event from route:reads.value { read: "shell.timeline", args: { document } }.',
    ),
  parent: alternativeRefSchema
    .optional()
    .describe("Start from another alternative's revision instead. Omit point."),
  readings: retainedReadingsSchema.describe("Ids of schedule readings to keep as evidence."),
  pins: z
    .array(z.uuid())
    .max(64)
    .default([])
    .describe("Ids of crossings the person pinned, to keep as evidence. Omit when you have none."),
});
export const alternativeEditRequestSchema = z
  .strictObject({
    alternativeId: alternativeIdSchema,
    expectedRevision: expectedRevisionSchema,
    edits: proposalsSchema.shape.edits
      .optional()
      .describe(
        "The whole list of proposed geometry, replacing the last one. An empty array withdraws it.",
      ),
    work: z
      .array(z.strictObject({ key: workKeySchema, doc: z.json() }))
      .max(64)
      .optional()
      .describe(
        "Whole tool Work documents to hold in this alternative. Copy key and doc from docs in op:alternatives.get, then change doc.",
      ),
  })
  .refine(({ edits, work }) => edits !== undefined || work?.length, {
    message: "Pass edits, work or both",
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
  alternativeId: alternativeIdSchema,
  expectedRevision: expectedRevisionSchema,
  views: retainedReadingsSchema.describe(
    "Ids of schedule readings used to show where a conflicting value appears.",
  ),
  resolutions: z
    .array(adoptionResolutionSchema)
    .max(512)
    .default([])
    .describe(
      "Omit first. When the answer is kind conflicts, copy work, path and current from each conflict and choose take.",
    ),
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
export const alternativeAdoptResultSchema = z.union([adoptedSchema, adoptionConflictsSchema]);
