import { z } from "zod";
import { documentKeySchema, type DocumentKey } from "../document-key.ts";
export { documentKeySchema, documentKeyCodec, type DocumentKey } from "../document-key.ts";

export const encodeDocumentKeyForUrl = (key: DocumentKey): string => encodeURIComponent(key);

export const openFenceSchema = z
  .strictObject({
    incarnationId: z.string().min(1),
    openId: z.string().min(1),
    keyEpoch: z.int().nonnegative(),
  })
  .readonly();
export type OpenFence = z.infer<typeof openFenceSchema>;

export const documentActTargetSchema = z
  .strictObject({
    key: documentKeySchema,
    fence: openFenceSchema,
  })
  .readonly();
export type DocumentActTarget = z.infer<typeof documentActTargetSchema>;

export const documentMarkSchema = z.strictObject({
  key: documentKeySchema,
  source: documentKeySchema,
  fence: openFenceSchema,
  changeRevision: z.int().nonnegative(),
  connection: z.string().min(1),
});
export type DocumentMark = z.infer<typeof documentMarkSchema>;

export const documentBasisSchema = z
  .strictObject({
    key: documentKeySchema,
    source: documentKeySchema,
    fence: openFenceSchema,
    revision: z.int().nonnegative(),
  })
  .readonly();
export type DocumentBasisRef = z.infer<typeof documentBasisSchema>;

export const documentChangeSpanSchema = z.strictObject({
  before: documentBasisSchema,
  after: documentBasisSchema,
});

export const documentLineageEventSchema = z
  .strictObject({
    lineageId: z.string().min(1),
    seq: z.int().nonnegative(),
    incarnationId: z.string().min(1),
    kind: z.enum(["save-as", "detach", "clone"]),
    fromKey: documentKeySchema,
    toKey: documentKeySchema,
    fromFence: openFenceSchema.nullable(),
    toFence: openFenceSchema.nullable(),
  })
  .readonly();
export type DocumentLineageEvent = z.infer<typeof documentLineageEventSchema>;

export const unsaved = (doc: { readonly stamp?: { readonly isModified: boolean } | null }) =>
  doc.stamp?.isModified !== false;
