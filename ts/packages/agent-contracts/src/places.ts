import { z } from "zod";
import { threadTabSchema, THREAD_TABS_MAX } from "./harness-thread.ts";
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
