import { z } from "zod";
import type { DocumentKey as SdkDocumentKey } from "@pe/host-contracts/pe-revit-contract";

/** The SDK mints this address. Its spelling is opaque to consumers. */
export type DocumentKey = SdkDocumentKey;

/**
 * The most characters a document key holds. The SDK mints keys from a path or a cloud id; a
 * Place stores its document in its own column, and this bounds it.
 */
export const DOCUMENT_KEY_MAX = 2048;
const wireKey = z.string().min(1).max(DOCUMENT_KEY_MAX);
export const documentKeySchema: z.ZodType<DocumentKey, string> = wireKey.refine(
  (value): value is DocumentKey => value.length > 0,
);

export const documentKeyCodec = z.codec(wireKey, documentKeySchema, {
  decode: (value) => documentKeySchema.parse(value),
  encode: (key) => key,
});

export const sameDocumentKey = (left: DocumentKey, right: DocumentKey): boolean => left === right;

export const encodeDocumentKeyForUrl = (key: DocumentKey): string => encodeURIComponent(key);

/** Decodes a raw query component before the query parser has unescaped it. */
export function decodeDocumentKeyFromUrl(component: string): DocumentKey | null {
  try {
    return documentKeyCodec.safeDecode(decodeURIComponent(component)).data ?? null;
  } catch (error) {
    if (error instanceof URIError) return null;
    throw error;
  }
}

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

export const liveDocumentSchema = z
  .strictObject({
    key: documentKeySchema,
    fence: openFenceSchema,
    kind: z.enum(["project", "family"]),
    persistence: z.enum(["cloud", "local-workshared", "local", "unsaved"]),
    title: z.string(),
    path: z.string().nullable(),
    centralPath: z.string().nullable(),
    window: z.enum(["windowed", "headless"]).nullable(),
    isActive: z.boolean(),
    // beta.227: the model the bytes descend from, the save count and modified flag, and the documents
    // that load this one. A non-empty `hosts` is a loaded link, read-only through its hosts.
    source: documentKeySchema,
    stamp: z.strictObject({ saves: z.int().nonnegative(), isModified: z.boolean() }).readonly(),
    hosts: z.array(documentKeySchema).readonly(),
    changeRevision: z.int().nonnegative(),
  })
  .readonly();
export type LiveDocument = z.infer<typeof liveDocumentSchema>;

/** Does a document row hold unsaved work? An absent or unread stamp counts as unsaved (fail closed). */
export const unsaved = (doc: { readonly stamp?: { readonly isModified: boolean } | null }) =>
  doc.stamp?.isModified !== false;

export type DocumentResolutionRefusal = "document-closed" | "ambiguous" | "stale-fence";
export type DocumentResolution =
  | { readonly kind: "resolved"; readonly document: LiveDocument }
  | { readonly kind: DocumentResolutionRefusal };
