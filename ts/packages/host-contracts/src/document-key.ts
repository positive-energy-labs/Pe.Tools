import { z } from "zod";
import type { DocumentKey as SdkDocumentKey } from "./sdk-contract.ts";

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
