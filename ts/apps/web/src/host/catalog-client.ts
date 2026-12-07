import { generatedJsonSchema } from "@pe/host-contracts/decoders";
import type { z } from "zod";
import { createPeClient, type PeRouteId } from "@pe/agent-contracts/pe-api";
import { hostFetch } from "@pe/web-kernel/host/runtime";

const decoders = new Map<string, Promise<z.ZodType>>();
/**
 * The catalog entry's own response schema, decoded once per key (ADR 0028: a reading names a
 * catalog key and its schema). ponytail: lazy-loads the whole generated catalog (~1.2 MB) as one
 * chunk and converts draft-04 JSON Schema at runtime; have typegen emit per-op zod if that hurts.
 */
export function opResponseSchema(key: string): Promise<z.ZodType> {
  let decoder = decoders.get(key);
  if (!decoder) {
    decoder = Promise.all([
      import("@pe/host-contracts/catalog"),
      import("@pe/mcps/product-operations"),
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

const pe = createPeClient(undefined, (url, init) => hostFetch(url, init));
export type ComposeInput<K extends PeRouteId> = Parameters<typeof pe.call<K>>[1];
export type ComposeOutput<K extends PeRouteId> = Awaited<ReturnType<typeof pe.call<K>>>;

/** One host composition, named by its catalog route key and decoded by that route's own schema. */
export const callCompose = async <K extends PeRouteId>(
  context: { signal: AbortSignal; headers?: Readonly<Record<string, string>> },
  key: K,
  input: ComposeInput<K>,
  headers?: Readonly<Record<string, string>>,
): Promise<ComposeOutput<K>> => {
  const value = await pe.call(key, input, {
    signal: context.signal,
    headers: { ...context.headers, ...headers },
  });
  return value as ComposeOutput<K>;
};
