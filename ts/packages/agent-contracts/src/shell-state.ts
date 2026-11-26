import { z } from "zod";
import { documentActTargetSchema, documentKeySchema } from "./document-key.ts";
import { registerRowSchema } from "./notice-feed.ts";
import { navigationSnapshotSchema } from "./navigation.ts";
import { threadTabSchema } from "./harness-thread.ts";

export const shellDomains = ["Machine", "Inventory", "Places", "Threads", "Work", "Runs"] as const;
export type ShellDomain = (typeof shellDomains)[number];
const domain = z.enum(shellDomains);
const counter = z.int().nonnegative();
export const shellBasisSchema = z.strictObject({
  incarnation: counter,
  epoch: counter,
  rev: counter,
});
export type ShellBasis = z.infer<typeof shellBasisSchema>;
export const shellVectorSchema = z.record(domain, shellBasisSchema);
export type ShellVector = z.infer<typeof shellVectorSchema>;
const reads = z.partialRecord(domain, shellBasisSchema);

export const shellRunsSchema = z.strictObject({
  rows: z.array(registerRowSchema),
  delivered: z.record(z.string(), counter),
  seen: z.record(z.string(), counter),
  delivery: z.strictObject({ tray: z.boolean(), looking: z.array(z.string()) }),
});
export type ShellRuns = z.infer<typeof shellRunsSchema>;
export const shellWorkSchema = navigationSnapshotSchema.omit({ threads: true });

const placeReads = z.strictObject({});
const placeActSchemas = [
  z.strictObject({
    kind: z.literal("enroll-place"),
    reads: placeReads,
    place: threadTabSchema,
    mode: z.enum(["reuse", "duplicate"]),
  }),
  z.strictObject({
    kind: z.literal("retarget-place"),
    reads: placeReads,
    prior: threadTabSchema,
    link: threadTabSchema.shape.link,
    at: threadTabSchema.shape.at,
  }),
  z.strictObject({ kind: z.literal("close-place"), reads: placeReads, prior: threadTabSchema }),
] as const;
export type PlaceAct = z.infer<(typeof placeActSchemas)[number]>;

export const shellActSchema = z.discriminatedUnion("kind", [
  ...placeActSchemas,
  z.strictObject({
    kind: z.literal("write-fields"),
    reads,
    key: documentKeySchema,
    expected: counter,
    fields: z.record(z.string(), z.json()),
    wrote: z.array(z.string()).optional(),
    park: z.literal(true).optional(),
  }),
  z.strictObject({ kind: z.literal("select-thread"), reads, thread: z.string().min(1).nullable() }),
  z.strictObject({
    kind: z.literal("see"),
    mark: z.enum(["delivered", "seen"]),
    reads,
    items: z
      .array(z.strictObject({ id: z.string().min(1), revision: counter }))
      .min(1)
      .max(200),
  }),
]);
export type ShellAct = z.infer<typeof shellActSchema>;

export const shellActReads = {
  "enroll-place": [],
  "retarget-place": [],
  "close-place": [],
  "write-fields": ["Inventory", "Places"],
  "select-thread": ["Threads"],
  see: ["Runs"],
  native: ["Inventory"],
} as const satisfies Record<ShellAct["kind"] | "native", readonly ShellDomain[]>;

const placeCommitSchemas = [
  z.strictObject({
    kind: z.literal("place-saved"),
    bases: shellVectorSchema,
    place: threadTabSchema,
  }),
  z.strictObject({
    kind: z.literal("place-closed"),
    bases: shellVectorSchema,
    next: threadTabSchema.nullable(),
  }),
] as const;
export type PlaceCommit = z.infer<(typeof placeCommitSchemas)[number]>;

export const shellActResultSchema = z.discriminatedUnion("kind", [
  ...placeCommitSchemas,
  z.strictObject({ kind: z.literal("committed"), bases: shellVectorSchema }),
  z.discriminatedUnion("reason", [
    z.strictObject({
      kind: z.literal("refused"),
      reason: z.enum([
        "read-set",
        "stale-basis",
        "stale-revision",
        "stale-fence",
        "closed",
        "ambiguous",
        "missing",
        "place-limit",
      ]),
    }),
    z.strictObject({
      kind: z.literal("refused"),
      reason: z.literal("invalid-place-link"),
      error: z.string(),
    }),
  ]),
]);
export type ShellActResult = z.infer<typeof shellActResultSchema>;
export type ShellActRefusal = Extract<ShellActResult, { kind: "refused" }>;
export const shellDispatchFenceSchema = z.strictObject({ reads, target: documentActTargetSchema });
export type ShellDispatchFence = z.infer<typeof shellDispatchFenceSchema>;

export const shellOutcomeSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("success"), value: z.unknown() }),
  z.strictObject({ kind: z.literal("failure"), error: z.string() }),
]);
export const shellFrameSchema = z.strictObject({
  domain,
  basis: shellBasisSchema,
  vector: shellVectorSchema,
  outcome: shellOutcomeSchema,
});
export type ShellFrame = z.infer<typeof shellFrameSchema>;
export const shellTransferSchema = z.strictObject({
  kind: z.enum(["full", "delta"]),
  sequence: counter,
  frames: z.array(shellFrameSchema).min(1).max(shellDomains.length),
});
export type ShellTransfer = z.infer<typeof shellTransferSchema>;
export type ShellCut = Readonly<Record<ShellDomain, ShellFrame>>;
