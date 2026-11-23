import { z } from "zod";
import { documentActTargetSchema, documentKeySchema } from "./document-key.ts";
import { noticeRowSchema } from "./notice-feed.ts";
import { placesFileSchema } from "./places.ts";

export const shellDomains = ["Machine", "Inventory", "Places", "Attention", "Threads"] as const;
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

export const noticeDispositionSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("ack"), revision: counter }),
  z.strictObject({ kind: z.literal("snooze"), revision: counter, until: counter }),
]);
export const shellAttentionSchema = z.strictObject({
  rows: z.array(noticeRowSchema),
  disposition: z.record(z.string(), noticeDispositionSchema),
});
export type ShellAttention = z.infer<typeof shellAttentionSchema>;

export const shellActSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("replace-tabs"), reads, places: placesFileSchema.shape.places }),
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
    kind: z.literal("dispose-notice"),
    reads,
    items: z
      .array(z.strictObject({ id: z.string().min(1), revision: counter }))
      .min(1)
      .max(200),
    disposition: z.enum(["ack", "snooze"]),
  }),
]);
export type ShellAct = z.infer<typeof shellActSchema>;

export const shellActReads = {
  "replace-tabs": ["Places"],
  "write-fields": ["Inventory", "Places"],
  "select-thread": ["Threads"],
  "dispose-notice": ["Attention"],
  native: ["Inventory", "Places"],
} as const satisfies Record<ShellAct["kind"] | "native", readonly ShellDomain[]>;

export const shellActResultSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("committed"), bases: shellVectorSchema }),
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
    ]),
  }),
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
