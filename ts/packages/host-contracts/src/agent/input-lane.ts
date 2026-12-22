import { z } from "zod";
import { documentActTargetSchema } from "./document-key.ts";

const inputKinds = [
  "native",
  "document",
  "work",
  "files",
  "marks",
  "clock",
  "artifacts",
  "receipts",
  "resource",
] as const;

const truncationSchema = z.strictObject({
  at: z.number().int().positive(),
  stoppedAt: z.number().finite(),
  site: z.enum(["occurrence", "failure", "json", "work", "builtin"]),
  op: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/),
  reason: z.enum(["full", "io", "encoding", "unsupported", "setup", "observer", "backlog"]),
});

export const sourceProvenanceSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("live"),
    capturing: z.boolean(),
    truncated: truncationSchema.optional(),
    document: documentActTargetSchema.optional(),
  }),
  z.strictObject({ kind: z.literal("fixture"), name: z.string() }),
  z.strictObject({
    kind: z.literal("recording"),
    at: z.string().nullable(),
    build: z.string(),
    catalog: z.string(),
    coverage: z.array(z.enum(inputKinds)),
    truncated: truncationSchema.optional(),
  }),
]);
export type SourceProvenance = z.infer<typeof sourceProvenanceSchema>;
