import { z } from "zod";

declare const documentKeyBrand: unique symbol;

/** The SDK mints this address. Its spelling is opaque to consumers. */
export type DocumentKey = string & { readonly [documentKeyBrand]: true };

const isDocumentKey = (value: unknown): value is DocumentKey =>
  typeof value === "string" && value.length > 0;
const invalidDocumentKey = "Expected a non-empty document key";

export const documentKeySchema = z.custom<DocumentKey>(isDocumentKey, {
  message: invalidDocumentKey,
});

export const documentKeyCodec = z.codec(z.string(), documentKeySchema, {
  decode: (value, ctx) => {
    if (isDocumentKey(value)) return value;
    ctx.issues.push({ code: "custom", input: value, message: invalidDocumentKey });
    return z.NEVER;
  },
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
    sourceClosed: z.boolean(),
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
    isModified: z.boolean(),
    changeRevision: z.int().nonnegative(),
  })
  .readonly();
export type LiveDocument = z.infer<typeof liveDocumentSchema>;

export type DocumentResolutionRefusal = "document-closed" | "ambiguous" | "stale-fence";
export type DocumentResolution =
  | { readonly kind: "resolved"; readonly document: LiveDocument }
  | { readonly kind: DocumentResolutionRefusal };
