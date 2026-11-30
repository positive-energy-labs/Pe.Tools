import { z } from "zod";
import { addressSchema } from "./target.ts";
import { documentKeySchema, openFenceSchema } from "./document-key.ts";
import { basisSchema } from "./caller.ts";
import { consumedSchema, commandRefusalSchema } from "./command.ts";
import { effectSchema } from "./run-registry.ts";

// Retained evidence is not fresh authority. ADR 0060: a row written before the key cutover names
// its document by a session and openId; it fails these strict shapes and is dropped, never migrated.
const incarnation = z.strictObject({
  pid: z.number().int().positive(),
  startedAt: z.number().int().positive(),
});
export const retainedOriginalTargetSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("host") }),
  z.strictObject({
    kind: z.literal("sdk-session"),
    selection: z.union([
      z.strictObject({ id: z.string().min(1) }),
      z.strictObject({ pid: z.number().int().positive() }),
    ]),
  }),
  z.strictObject({
    kind: z.literal("session"),
    session: z.string().min(1),
    processIncarnation: incarnation.optional(),
  }),
  z.strictObject({
    kind: z.literal("document"),
    key: documentKeySchema,
    fence: openFenceSchema.optional(),
  }),
]);
export type RetainedOriginalTarget = z.infer<typeof retainedOriginalTargetSchema>;

const workFields = {
  route: z.string().min(1).max(100),
  target: z.null(),
  work: z.never().optional(),
};
export const retainedWorkKeySchema = z.discriminatedUnion("binding", [
  z.strictObject({ ...workFields, binding: z.literal("document"), target: documentKeySchema }),
  z.object({ ...workFields, binding: z.literal("address"), target: addressSchema }),
  z.object({
    ...workFields,
    binding: z.literal("workspace"),
    work: z.string().trim().min(1).max(200),
  }),
  z.object({ ...workFields, binding: z.literal("host") }),
]);
export type RetainedWorkKey = z.infer<typeof retainedWorkKeySchema>;
const handle = z.strictObject({
  key: retainedWorkKeySchema,
  revision: z.number().int().nonnegative(),
});
export const retainedBasisSchema = basisSchema;
const [work, member, file, mark, process, ...otherConsumed] = consumedSchema.options;
/** Lines written before K2 carry inline bytes no reader uses; storage drops them before the strict parse. */
const withoutRetiredBytes = (value: unknown) => {
  if (typeof value !== "object" || value === null || !("kind" in value)) return value;
  const retired =
    value.kind === "member"
      ? ["bytesBase64", "blob"]
      : value.kind === "file"
        ? ["bytesBase64"]
        : [];
  return Object.fromEntries(Object.entries(value).filter(([key]) => !retired.includes(key)));
};
export const retainedConsumedSchema = z.preprocess(
  withoutRetiredBytes,
  z.discriminatedUnion("kind", [
    work.extend({ probe: work.shape.probe.extend({ handle }) }),
    member,
    file,
    mark,
    process.extend({ probe: process.shape.probe.extend({ target: retainedOriginalTargetSchema }) }),
    ...otherConsumed,
  ]),
);
const [invalid, revision, stale, ...otherRefusals] = commandRefusalSchema.options;
export const retainedRefusalSchema = z.discriminatedUnion("kind", [
  invalid,
  revision.extend({ handle }),
  stale.extend({ consumed: z.array(retainedConsumedSchema) }),
  ...otherRefusals,
]);
export const retainedFootprintSchema = z.array(effectSchema);
