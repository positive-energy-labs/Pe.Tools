import { z } from "zod";
import {
  actorSchema,
  decisionKeySchema,
  decisionSetIdSchema,
  decisionSubjectSchema,
  personKeySchema,
} from "./decision-key.ts";
import { readingNameSchema, readingValueSchema } from "./reading-handle.ts";
import { canonicalRouteInput } from "./route-doc.ts";

export const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/);
const setOf = <S extends z.ZodType<string>>(item: S, min = 0) =>
  z
    .array(item)
    .min(min)
    .transform((items) => [...new Set(items)].sort());

const basisSchema = z.strictObject({
  inputs: z.array(
    z.strictObject({
      reading: readingNameSchema,
      subject: decisionSubjectSchema.optional(),
      values: z.record(z.string().min(1), readingValueSchema),
    }),
  ),
  covers: setOf(decisionSubjectSchema),
  calc: z.string().min(1),
});
const fingerprintSchema = z.record(
  z.string().min(1),
  readingValueSchema.extend({ tolerance: z.number().nonnegative().optional() }),
);
const common = {
  v: z.literal(1),
  key: decisionKeySchema,
  label: z.string().min(1),
  recordedBy: personKeySchema,
  recordedAt: z.iso.datetime({ precision: 3 }),
  proposedBy: actorSchema,
  acceptedBy: personKeySchema.optional(),
  why: z.string(),
};
const valueSchema = z.strictObject({
  ...common,
  kind: z.literal("value"),
  value: z.json(),
  unit: z.string().min(1).optional(),
  replaces: setOf(sha256Schema),
  basis: basisSchema.optional(),
  fingerprints: z.record(decisionSubjectSchema, fingerprintSchema).optional(),
  citation: sha256Schema.optional(),
});
const withdrawalSchema = z.strictObject({
  ...common,
  kind: z.literal("withdrawal"),
  replaces: setOf(sha256Schema, 1),
});
export const decisionSchema = z.discriminatedUnion("kind", [valueSchema, withdrawalSchema]);
const stamped = { v: true, recordedBy: true, recordedAt: true, replaces: true } as const;
export const decisionDraftSchema = z.discriminatedUnion("kind", [
  valueSchema.omit(stamped),
  withdrawalSchema.omit(stamped),
]);
export type DecisionDraft = z.output<typeof decisionDraftSchema>;

const place = { folder: z.string().min(1).optional(), set: decisionSetIdSchema.optional() };
const authored = { proposedBy: true, acceptedBy: true } as const;
export const decisionsReadRequestSchema = z.strictObject({
  ...place,
  key: decisionKeySchema.optional(),
});
export const decisionsRecordRequestSchema = z.strictObject({
  ...place,
  decision: z.discriminatedUnion("kind", [
    valueSchema.omit(stamped).omit(authored),
    withdrawalSchema.omit(stamped).omit(authored),
  ]),
  saw: z.array(sha256Schema),
  proposedBy: actorSchema.optional(),
  citePath: z.string().min(1).optional(),
});
export type Decision = z.output<typeof decisionSchema>;

export const decisionBytes = (decision: z.input<typeof decisionSchema>): Uint8Array =>
  new TextEncoder().encode(canonicalRouteInput(decisionSchema.parse(decision)));

export function readDecision(
  bytes: Uint8Array,
): { readonly ok: true; readonly decision: Decision } | { readonly ok: false; reason: string } {
  try {
    const parsed = decisionSchema.safeParse(
      JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)),
    );
    return parsed.success
      ? { ok: true, decision: parsed.data }
      : { ok: false, reason: z.prettifyError(parsed.error) };
  } catch (error) {
    return { ok: false, reason: `not UTF-8 JSON: ${String(error)}` };
  }
}

export type DecisionFile = { readonly sha256: string; readonly decision: Decision };
const laterFirst = (a: DecisionFile, b: DecisionFile) =>
  a.decision.recordedAt === b.decision.recordedAt
    ? a.sha256 < b.sha256
      ? 1
      : -1
    : a.decision.recordedAt < b.decision.recordedAt
      ? 1
      : -1;
const says = ({ decision }: DecisionFile) =>
  decision.kind === "value" ? canonicalRouteInput([decision.value, decision.unit ?? null]) : "";

export function standing(filesOfOneKey: readonly DecisionFile[]) {
  const replaced = new Set(filesOfOneKey.flatMap((file) => file.decision.replaces));
  const open = filesOfOneKey.filter((file) => !replaced.has(file.sha256)).sort(laterFirst);
  return {
    open,
    replaces: open.map((file) => file.sha256),
    contested: new Set(open.map(says)).size > 1,
    inEffect: open[0]?.decision.kind === "value" ? open[0] : null,
  };
}
