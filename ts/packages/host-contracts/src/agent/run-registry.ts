import { documentKeySchema } from "./document-key.ts";
import { z } from "zod";
import { callerRunRefSchema } from "./caller.ts";

/** Immutable causal identity, minted before the harness receives a prompt. */
export const runRefSchema = callerRunRefSchema;
export type RunRef = z.infer<typeof runRefSchema>;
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
export type Effect = z.infer<typeof effectSchema>;
export const footprintSchema = z.array(effectSchema);
export type Footprint = z.infer<typeof footprintSchema>;
