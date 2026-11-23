import { z } from "zod";
import type { Caller } from "./caller.ts";
import { documentKeySchema, type DocumentKey } from "./document-key.ts";

/**
 * The two acts on a project document that Pea does not do without the person (ADR 0038 and ADR 0052).
 * This list is the whole set: nothing else asks. Growing it is a visible edit and the owner's
 * decision. A guarded act never waits inside a tool call: its door returns "held" at once.
 */
export const GUARDED_ACTS = ["synchronize", "overwrite-or-discard"] as const;
export const guardedActSchema = z.enum(GUARDED_ACTS);
export type GuardedAct = z.infer<typeof guardedActSchema>;

export const holdOriginSchema = z.strictObject({
  threadId: z.string().min(1),
  runId: z.string().min(1).nullable(),
});
export const holdOrigin = (caller: Caller): z.infer<typeof holdOriginSchema> | null =>
  caller.kind === "pea" ? { threadId: caller.thread, runId: caller.run?.turn ?? null } : null;

// Receipt exports describe the SDK's opaque key as a non-empty JSON string.
const holdDocumentKey: z.ZodType<DocumentKey, string> = z
  .string()
  .min(1)
  .refine((key): key is DocumentKey => documentKeySchema.safeParse(key).success);

const holdIdentitySchema = z.strictObject({
  documentKey: holdDocumentKey.nullable(),
  origin: holdOriginSchema.nullable(),
});
type HoldIdentity = z.infer<typeof holdIdentitySchema>;

/** What a held door tells its caller: the act was not done, and who can do it. Never a person's "no". */
export const heldSchema = z.strictObject({
  kind: z.literal("held"),
  act: guardedActSchema,
  /** Starts with "Held": says what was not done and how the person does it themselves. */
  message: z.string().startsWith("Held"),
  /** Older receipts omitted identity. New holds carry explicit nulls for unreadable facts. */
  identity: holdIdentitySchema.optional(),
});
export type Held = z.infer<typeof heldSchema>;

const WHAT: Record<GuardedAct, string> = {
  synchronize: "Synchronizing with central",
  "overwrite-or-discard": "Overwriting or discarding the model's state",
};

/** The one wording of a held act. `subject` names the document or file; `how` is the person's own door. */
export const held = (
  act: GuardedAct,
  subject: string,
  how: string,
  identity?: HoldIdentity,
): Held => ({
  kind: "held",
  act,
  message: `Held, not done: ${WHAT[act]} is the person's act, and ${subject} was not touched. ${how} The person has not been asked and has not said no: carry on with the rest of the work and tell them this is waiting on them.`,
  ...(identity && { identity }),
});
