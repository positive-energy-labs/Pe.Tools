import { z } from "zod";
import { authorSchema } from "./author.ts";
import { workKeySchema } from "./route-state.ts";

const stepRefSchema = z.union([
  z.strictObject({
    step: z.string().regex(/^[0-9a-f]{64}$/),
    label: z.string(),
  }),
  z.strictObject({ homeWrite: z.number().int().positive(), label: z.string() }),
]);
export type StepRef = z.infer<typeof stepRefSchema>;

const by = authorSchema.or(z.literal("unknown"));

export const homeWriteRowSchema = z.strictObject({
  kind: z.literal("home-write"),
  seq: z.number().int().positive(),
  place: z.string(),
  tier: z.enum(["user", "project", "firm"]),
  relPath: z.string(),
  sha256: z.string().nullable(),
  priorSha256: z.string().nullable(),
  by,
  at: z.string(),
  owner: z.string(),
  undoneBySeq: z.number().int().positive().nullable(),
});

const timelineRowSchema = z.union([
  z.strictObject({
    kind: z.enum(["edit", "restore"]),
    work: workKeySchema,
    revision: z.number().int().nonnegative(),
    by,
    label: z.string(),
    state: z.enum(["applied", "undone", "superseded", "blocked"]),
    notWritten: z
      .strictObject({ invocation: z.string(), reason: z.string(), rejected: z.boolean() })
      .optional(),
    blockedBy: z
      .union([
        z.strictObject({ receipt: z.string(), label: z.string() }),
        z.strictObject({ reason: z.string() }),
      ])
      .optional(),
    at: z.number(),
  }),
  z.strictObject({
    kind: z.literal("receipt"),
    id: z.string(),
    work: workKeySchema.nullable(),
    label: z.string(),
    by,
    state: z.string(),
    touched: z.unknown().optional(),
    at: z.number(),
  }),
  z.strictObject({
    kind: z.literal("point"),
    id: z.string(),
    reason: z.enum(["captured", "afterWrite", "synced"]),
    receipt: z.string().optional(),
    at: z.number(),
  }),
  homeWriteRowSchema.extend({ undoable: z.boolean() }),
]);

export const workTimelineSchema = z.strictObject({
  rows: z.array(timelineRowSchema).readonly(),
  undo: stepRefSchema.nullable(),
  redo: stepRefSchema.nullable(),
  refusal: z.strictObject({ undo: z.string().nullable(), redo: z.string().nullable() }),
});
export type WorkTimeline = z.infer<typeof workTimelineSchema>;

export const workTimelineArgsSchema = z.strictObject({
  works: z.array(workKeySchema).readonly(),
  document: workKeySchema
    .refine((key) => key.binding === "document", "Timeline needs a document binding")
    .optional(),
});

export const workStepRequestSchema = z.strictObject({
  direction: z.enum(["undo", "redo"]),
  works: z.array(workKeySchema).readonly(),
  document: workTimelineArgsSchema.shape.document,
  expected: stepRefSchema,
});

export type WorkStepRequest = z.infer<typeof workStepRequestSchema>;

export const WORK_TIMELINE_READ = "work.timeline";
