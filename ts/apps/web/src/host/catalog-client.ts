import { generatedJsonSchema } from "@pe/host-contracts/decoders";
import type { z } from "zod";

const decoders = new Map<string, Promise<z.ZodType>>();
/**
 * The catalog entry's own response schema, decoded once per key (ADR 0028: a reading names a
 * catalog key and its schema).
 */
export function opResponseSchema(key: string): Promise<z.ZodType> {
  let decoder = decoders.get(key);
  if (!decoder) {
    decoder = Promise.all([
      import("@pe/host-contracts/catalog"),
      import("@pe/product-catalog/operations"),
      import("@pe/host-contracts/decoders"),
    ]).then(([{ hostOpCatalog }, { tsOnlyOperationSchemas }, { effectDecoder }]) => {
      if (Object.hasOwn(tsOnlyOperationSchemas, key))
        return effectDecoder(
          tsOnlyOperationSchemas[key as keyof typeof tsOnlyOperationSchemas].response,
        );
      const entry = hostOpCatalog.find((candidate) => candidate.key === key);
      if (!entry) throw Error(`${key} is not in the op catalog`);
      return generatedJsonSchema(JSON.parse(entry.responseSchemaJson));
    });
    decoders.set(key, decoder);
    decoder.catch(() => decoders.delete(key));
  }
  return decoder;
}
