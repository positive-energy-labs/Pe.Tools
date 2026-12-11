import { z } from "zod";

/** A remembered document connection is display context, never native execution authority. */
export const threadWorkSchema = z.strictObject({
  threadId: z.string().min(1),
  /** What could not be read for this chat; absent when everything was. */
  gaps: z
    .strictObject({
      /** Its saved links could not be read (distinct from having none), so nothing is listed. */
      links: z.boolean(),
      /** How many of its linked Work records could not be read. */
      unreadable: z.number().int().nonnegative(),
    })
    .optional(),
  place: z.string().min(1).optional(),
  documents: z.array(
    z.strictObject({
      id: z.string().min(1),
      name: z.string().min(1),
      availability: z.enum(["open", "closed", "unknown"]),
    }),
  ),
  works: z.array(
    z.strictObject({
      id: z.string().min(1),
      documentId: z.string().min(1).nullable(),
      route: z.string().min(1),
      intent: z.string().min(1),
      /** Unique cells with a proposal, a staged value, or both. */
      unfinished: z.number().int().nonnegative(),
    }),
  ),
});
export type ThreadWork = z.infer<typeof threadWorkSchema>;

/** One batch serves the sidebar's Work lines. */
export const threadWorkSnapshotSchema = z.strictObject({
  observedAt: z.iso.datetime(),
  threads: z.array(threadWorkSchema),
});
export type ThreadWorkSnapshot = z.infer<typeof threadWorkSnapshotSchema>;
