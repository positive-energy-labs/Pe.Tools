import { documentKeyText as wireKey } from "./document-key-text.ts";
import { z } from "zod";

declare const documentKeyBrand: unique symbol;
export type DocumentKey = string & { readonly [documentKeyBrand]: true };

export const documentKeySchema: z.ZodType<DocumentKey, string> = wireKey.refine(
  (value): value is DocumentKey => value.length > 0,
);

export const documentKeyCodec = z.codec(wireKey, documentKeySchema, {
  decode: (value) => documentKeySchema.parse(value),
  encode: (key) => key,
});
