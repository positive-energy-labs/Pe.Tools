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

/** SDK opening and revision, plus the host connection that witnessed them. */
export const documentMarkSchema = z.strictObject({
  key: documentKeySchema,
  /**
   * The SDK basis source (the model the bytes descend from). With key, fence and revision it is the
   * exact SDK `DocumentBasis` a reading can ask `ChangesSince` about.
   */
  source: documentKeySchema,
  fence: openFenceSchema,
  changeRevision: z.int().nonnegative(),
  connection: z.string().min(1),
});
export type DocumentMark = z.infer<typeof documentMarkSchema>;

/**
 * The one TypeScript spelling of C# `DocumentBasisRef(Key, Source, Fence, Revision)` (SDK
 * `DocumentBasis`); all four fields are the reuse key. Every stored or wire basis uses this shape.
 */
export const documentBasisSchema = z
  .strictObject({
    key: documentKeySchema,
    source: documentKeySchema,
    fence: openFenceSchema,
    revision: z.int().nonnegative(),
  })
  .readonly();
export type DocumentBasisRef = z.infer<typeof documentBasisSchema>;

/** Every SDK change from `before` through `after`: the interval one relevance answer covers. */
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

/** Does a document row hold unsaved work? An absent or unread stamp counts as unsaved (fail closed). */
export const unsaved = (doc: { readonly stamp?: { readonly isModified: boolean } | null }) =>
  doc.stamp?.isModified !== false;
