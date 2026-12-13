import { z } from "zod";
import { documentKeySchema, type DocumentKey } from "./document-key.ts";

/**
 * The two acts on a project document that Pea does not do without the person (ADR 0038 and ADR 0052).
 * This list is the whole set: nothing else asks. Growing it is a visible edit and the owner's
 * decision. A guarded act never waits inside a tool call: its door returns "held" at once.
 */
export const GUARDED_ACTS = ["synchronize", "overwrite-or-discard"] as const;
export const guardedActSchema = z.enum(GUARDED_ACTS);

export const holdOriginSchema = z.strictObject({
  threadId: z.string().min(1),
  runId: z.string().min(1).nullable(),
});

// Receipt exports describe the SDK's opaque key as a non-empty JSON string.
const holdDocumentKey: z.ZodType<DocumentKey, string> = z
  .string()
  .min(1)
  .refine((key): key is DocumentKey => documentKeySchema.safeParse(key).success);

const holdIdentitySchema = z.strictObject({
  documentKey: holdDocumentKey.nullable(),
  origin: holdOriginSchema.nullable(),
});

/** What a held door tells its caller: the act was not done, and who can do it. Never a person's "no". */
export const heldSchema = z.strictObject({
  kind: z.literal("held"),
  act: guardedActSchema,
  /** Starts with "Held": says what was not done and how the person does it themselves. */
  message: z.string().startsWith("Held"),
  identity: holdIdentitySchema,
});
