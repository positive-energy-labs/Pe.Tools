import { z } from "zod";

const threadWorkSchema = z.strictObject({
  threadId: z.string().min(1),
  gaps: z
    .strictObject({
      links: z.boolean(),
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
      unfinished: z.number().int().nonnegative(),
    }),
  ),
});

export const threadWorkSnapshotSchema = z.strictObject({
  observedAt: z.iso.datetime(),
  threads: z.array(threadWorkSchema),
});
