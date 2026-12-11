import { z } from "zod";
import { documentActTargetSchema } from "./document-key.ts";

/**
 * Where a runtime's inputs come from (ADR 0031): the one lane host and shell share. `Store` is a
 * host-opened capability; a browser holds only its {@link SourceProvenance}, never a store or path.
 */
export type InputLane<Store> =
  | { readonly kind: "live"; readonly captureStore?: Store }
  | { readonly kind: "fixture"; readonly name: string }
  | { readonly kind: "recording"; readonly recordingStore: Store; readonly at: string | null };

/** Input kinds a historical body may need; a recording serves only the kinds its bundle covers. */
export const inputKinds = [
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
export type InputKind = (typeof inputKinds)[number];

/**
 * Where automatic capture stopped: `at` is the failed attempt's ordinal (1-based, in start order).
 * Interrupted or concurrent attempts can leave other gaps; this never claims a complete prefix.
 */
export const truncationSchema = z.strictObject({
  at: z.number().int().positive(),
  stoppedAt: z.number().finite(),
  site: z.enum(["occurrence", "failure", "json", "work", "builtin"]),
  /** Bounded operation identifier only; never arguments, paths or failure text. */
  op: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/),
  reason: z.enum(["full", "io", "encoding", "unsupported", "setup", "observer", "backlog"]),
});
export type Truncation = z.infer<typeof truncationSchema>;

/** The lane as surfaces may show it. A recording names its build, catalog and partial coverage. */
// TODO: Phase8 migrates this canonical schema and its header consumers together to native Effect.
export const sourceProvenanceSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("live"),
    capturing: z.boolean(),
    truncated: truncationSchema.optional(),
    /**
     * The exact document opening a read's native inputs confirmed they ran on. Absent when the read
     * touched no document, or touched more than one opening: such a read authorizes no act.
     */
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
