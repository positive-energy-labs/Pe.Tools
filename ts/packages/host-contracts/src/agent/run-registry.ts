import { z } from "zod";
import { documentKeySchema } from "./document-key.ts";
export const effectSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("document"), key: documentKeySchema }),
  z.strictObject({ kind: z.literal("session"), session: z.string() }),
  z.strictObject({
    kind: z.literal("member"),
    pod: z.string(),
    path: z.string(),
    location: z.string().optional(),
  }),
  z.strictObject({ kind: z.literal("file"), path: z.string() }),
  // An SDK-owned installation writes/prunes a complete verified destination subtree.
  z.strictObject({ kind: z.literal("directory"), path: z.string() }),
  z.strictObject({ kind: z.literal("publication"), page: z.string() }),
]);
export const footprintSchema = z.array(effectSchema);
export type Footprint = z.infer<typeof footprintSchema>;
