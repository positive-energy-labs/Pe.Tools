import { documentKeyText as wireKey } from "./document-key-text.ts";
import { z } from "zod";
import type { DocumentKey as SdkDocumentKey } from "./sdk-contract.ts";

export type DocumentKey = SdkDocumentKey;

export const documentKeySchema: z.ZodType<DocumentKey, string> = wireKey.refine(
  (value): value is DocumentKey => value.length > 0,
);

export const documentKeyCodec = z.codec(wireKey, documentKeySchema, {
  decode: (value) => documentKeySchema.parse(value),
  encode: (key) => key,
});
