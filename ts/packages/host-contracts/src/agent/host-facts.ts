import { z } from "zod";
import { documentKeySchema } from "./document-key.ts";
import { receiptSchema } from "./receipts.ts";
import { feedDepSchema } from "./feed.ts";

/**
 * One published host fact (`pe.db` `host_fact`, ADR 0067): the host's one sequenced, durable,
 * replayable record, so every surface sees the same history in the same order. `seq` is monotonic
 * across restarts. A reader keeps the last `seq` it applied and resumes after it
 * (`/feed?after=<seq>`), so a reconnect neither misses nor double-applies. Retention drops the oldest
 * rows: an `after` below the floor reads as a gap, and the reader re-reads its owner's snapshot.
 */
export const hostEventSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("receipt"), receipt: receiptSchema }),
  z.strictObject({
    kind: z.literal("document-lifecycle"),
    action: z.enum(["document-opened", "document-closed", "document-moved"]),
    document: documentKeySchema,
    next: documentKeySchema.nullable(),
    lifetime: z.string(),
  }),
  /** One committed Work revision: `key` is the Work's address (`workKey`). */
  z.strictObject({
    kind: z.literal("work"),
    key: z.string().min(1),
    revision: z.number().int().nonnegative(),
  }),
  /**
   * A reading's source changed: whoever holds a value read under `key` or holding `dep` reads it
   * again. The appender names `dep` (Seam 2); the feed never guesses it from `key`.
   */
  z.strictObject({ kind: z.literal("reading"), key: z.string().min(1), dep: feedDepSchema }),
]);
export type HostEvent = z.infer<typeof hostEventSchema>;

export const hostFactEntrySchema = z.strictObject({
  seq: z.number().int().positive(),
  at: z.iso.datetime(),
  event: hostEventSchema,
});
export type HostFactEntry = z.infer<typeof hostFactEntrySchema>;
