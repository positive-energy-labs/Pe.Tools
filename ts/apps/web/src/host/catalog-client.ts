import { generatedJsonSchema } from "@pe/host-contracts/native-schemas";
import type { z } from "zod";

const decoders = new Map<string, Promise<z.ZodType>>();
export function opResponseSchema(key: string): Promise<z.ZodType> {
  let decoder = decoders.get(key);
  if (!decoder) {
    decoder = Promise.all([
      import("@pe/host-contracts/catalog"),
      import("@pe/product-catalog/operations"),
      import("@pe/host-contracts/native-schemas"),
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
