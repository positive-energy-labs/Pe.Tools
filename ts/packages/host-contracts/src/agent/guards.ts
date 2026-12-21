import { z } from "zod";
import { documentKeySchema, type DocumentKey } from "./document-key.ts";

const GUARDED_ACTS = ["synchronize", "overwrite-or-discard"] as const;
export const guardedActSchema = z.enum(GUARDED_ACTS);

export const holdOriginSchema = z.strictObject({
  threadId: z.string().min(1),
  runId: z.string().min(1).nullable(),
});

const holdDocumentKey: z.ZodType<DocumentKey, string> = z
  .string()
  .min(1)
  .refine((key): key is DocumentKey => documentKeySchema.safeParse(key).success);

const holdIdentitySchema = z.strictObject({
  documentKey: holdDocumentKey.nullable(),
  origin: holdOriginSchema.nullable(),
});

export const heldSchema = z.strictObject({
  kind: z.literal("held"),
  act: guardedActSchema,
  message: z.string().startsWith("Held"),
  identity: holdIdentitySchema,
});
