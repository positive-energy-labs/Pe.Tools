import { z } from "zod";
import type { DocumentKey as SdkDocumentKey } from "../sdk-contract.ts";

/** The SDK mints this address. Its spelling is opaque to consumers. */
export type DocumentKey = SdkDocumentKey;

/**
 * The most characters a document key holds. The SDK mints keys from a path or a cloud id; a
 * Place stores its document in its own column, and this bounds it.
 */
const DOCUMENT_KEY_MAX = 2048;
const wireKey = z.string().min(1).max(DOCUMENT_KEY_MAX);
export const documentKeySchema: z.ZodType<DocumentKey, string> = wireKey.refine(
  (value): value is DocumentKey => value.length > 0,
);

export const documentKeyCodec = z.codec(wireKey, documentKeySchema, {
  decode: (value) => documentKeySchema.parse(value),
  encode: (key) => key,
});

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
   * exact SDK `DocumentBasis` a reading can ask `ChangesSince` about. The roster row may omit it; a
   * mark without it can still gate mutation (exact equality) but can never seed reuse.
   */
  source: documentKeySchema.optional(),
  fence: openFenceSchema,
  changeRevision: z.int().nonnegative(),
  connection: z.string().min(1),
});
export type DocumentMark = z.infer<typeof documentMarkSchema>;

/** Wire copy of the SDK `DocumentBasis(Key, Source, Fence, Revision)`; all four fields are the reuse key. */
const documentBasisSchema = z.strictObject({
  key: documentKeySchema,
  source: documentKeySchema,
  fence: openFenceSchema,
  revision: z.int().nonnegative(),
});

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
