import { z } from "zod";
import { workHandleSchema } from "./command.ts";
import { documentKeySchema, openFenceSchema } from "./document-key.ts";

export const historyPoseSchema = z.object({
  instance: z.string().min(1).max(256),
  route: z.string().min(1).max(256),
  page: z.record(z.string(), z.unknown()),
  href: z
    .string()
    .max(16384)
    .refine((href) => href.startsWith("/") && !href.startsWith("//")),
});
/** One read a Page answered at a point: keyed by `(read, args, document)` (`key`), never by reader. */
export const historyBindingSchema = z.object({
  instance: z.string(),
  read: z.string(),
  key: z.string(),
  evaluation: z.string(),
  inputs: z.string(),
  taking: z.string(),
  state: z.enum(["current", "refresh-needed"]),
  reason: z.string().optional(),
});
const historyStateSchema = z.object({
  address: documentKeySchema,
  poses: z.array(historyPoseSchema),
  publications: z.array(historyBindingSchema).max(128),
});
export const openingGapSchema = z.strictObject({
  kind: z.enum(["ambiguous-opening", "stale-opening"]),
  reason: z.string(),
  openings: z.array(openFenceSchema),
});
export type OpeningGap = z.infer<typeof openingGapSchema>;

export const historyPointSchema = z.object({
  openingGap: openingGapSchema.optional(),
  id: z.uuid(),
  document: documentKeySchema,
  at: z.number(),
  takingRange: z.object({
    start: z.number().int().nonnegative(),
    end: z.number().int().nonnegative(),
  }),
  reason: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("afterWrite"), receipt: z.string() }),
    z.object({ kind: z.literal("synced") }),
    z.object({ kind: z.literal("captured") }),
  ]),
  history: historyStateSchema,
});
export const recordedWorkSchema = z.object({
  handle: workHandleSchema,
  revision: z.number(),
  doc: z.unknown(),
});
/** Replay admission is host-owned, using the same resolver as opening a pane. */
export const historyListSchema = z.object({
  points: z.array(historyPointSchema),
  unavailable: z.array(z.object({ point: z.string(), instance: z.string(), reason: z.string() })),
  problem: z.string().nullable(),
  capturing: z.boolean(),
});
export type HistoryPoint = z.infer<typeof historyPointSchema>;
