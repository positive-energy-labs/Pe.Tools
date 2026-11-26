import { z } from "zod";
/** A canonical Place saved by the window. */
export const THREAD_TABS_MAX = 12;
export const threadTabSchema = z.strictObject({
  id: z.uuid(),
  /** A builtin key or a registered route's key; `canonicalPlace` checks it against live registration. */
  route: z.string().min(1).max(256),
  link: z.string().min(1).max(8192),
  at: z.iso.datetime(),
});
export type ThreadTab = z.infer<typeof threadTabSchema>;
import { documentKeySchema } from "./document-key.ts";

/** The machine's shared list. Focus belongs to each window. */
export const placesFileSchema = z.strictObject({
  places: z.array(threadTabSchema).max(THREAD_TABS_MAX),
  fields: z
    .record(
      documentKeySchema,
      z.strictObject({
        revision: z.int().nonnegative(),
        value: z.record(z.string(), z.json()),
      }),
    )
    .default({}),
});
export type PlacesFile = z.infer<typeof placesFileSchema>;
