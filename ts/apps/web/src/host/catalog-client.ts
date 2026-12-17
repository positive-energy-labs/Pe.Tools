import { generatedJsonSchema } from "@pe/host-contracts/decoders";
import type { z } from "zod";

const decoders = new Map<string, Promise<z.ZodType>>();
/**
 * The catalog entry's own response schema, decoded once per key (ADR 0028: a reading names a
 * catalog key and its schema). A row that publishes `responseSchemaJson` (every native row, and a
 * host-local row with a declared type such as `rehearsal.run`) is read through that published schema,
 * the one `GET /ops` serves; only a host-local row without one falls back to its local decoder.
 */
export function opResponseSchema(key: string): Promise<z.ZodType> {
  let decoder = decoders.get(key);
  if (!decoder) {
    decoder = Promise.all([
      import("@pe/host-contracts/catalog"),
      import("@pe/product-catalog/operations"),
      import("@pe/host-contracts/decoders"),
    ]).then(
      ([
        { hostOpCatalog },
        { tsOnlyOperationCatalog, tsOnlyOperationSchemas },
        { effectDecoder },
      ]) => {
        const entry: { readonly responseSchemaJson?: string } | undefined =
          tsOnlyOperationCatalog.find((row) => row.key === key) ??
          hostOpCatalog.find((row) => row.key === key);
        if (!entry) throw Error(`${key} is not in the op catalog`);
        if (entry.responseSchemaJson)
          return generatedJsonSchema(JSON.parse(entry.responseSchemaJson));
        return effectDecoder(
          tsOnlyOperationSchemas[key as keyof typeof tsOnlyOperationSchemas].response,
        );
      },
    );
    decoders.set(key, decoder);
    decoder.catch(() => decoders.delete(key));
  }
  return decoder;
}
