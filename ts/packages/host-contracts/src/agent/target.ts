import { z } from "zod";
import { documentActTargetSchema, documentKeySchema, type OpenFence } from "./document-key.ts";
import { sdkSessionSelectionSchema } from "./sdk-session.ts";

export { documentKeySchema, type DocumentKey } from "./document-key.ts";

export const sameOpenFence = (a: OpenFence, b: OpenFence): boolean =>
  a.incarnationId === b.incarnationId && a.openId === b.openId && a.keyEpoch === b.keyEpoch;

const documentAddressPattern =
  /^(?:[A-Za-z]:[\\/]|\\\\)|^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const addressSchema = z
  .string()
  .refine(
    (value) => documentAddressPattern.test(value),
    "an Address must be a cloud model GUID or absolute path",
  )
  .brand<"Address">();
export type Address = z.infer<typeof addressSchema>;

export const documentRequestSchema = z.strictObject({
  kind: z.literal("document"),
  key: documentKeySchema,
  session: z.string().min(1).optional(),
});

const exactIdentity = documentActTargetSchema.unwrap().shape;

const documentExecutionTarget = z.union([
  documentRequestSchema.extend(exactIdentity),
  documentRequestSchema,
]);

export const executionTargetSchema = z.union([
  z.strictObject({ kind: z.literal("host") }),
  z.strictObject({ kind: z.literal("sdk-session"), selection: sdkSessionSelectionSchema }),
  z.strictObject({ kind: z.literal("session"), session: z.string().min(1) }),
  documentExecutionTarget,
]);
export type ExecutionTarget = z.infer<typeof executionTargetSchema>;

export const documentReadTargetSchema = z.union([
  documentKeySchema,
  documentExecutionTarget.transform((target) => target.key),
]);
