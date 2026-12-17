/**
 * The catalog-generated native request/response schemas, zod-only: a Pod artifact bundles this
 * module (no effect, which `decoders.ts` keeps for `effectDecoder`). Imports only zod, the
 * generated catalog, and types (the host read door, `apps/host/src/reads/door.ts`, is pinned).
 */
import { z } from "zod";
import { hostOpCatalog, hostOwnedOpCatalog } from "../generated/host-catalog.generated.ts";
import type { HostOps } from "../generated/host-ops.generated.ts";
import type { HostOperationKey } from "./operation-types.ts";

/** Every native row, public and host-owned: the wire schemas serve the host's own callers too. */
const nativeRows = [...hostOpCatalog, ...hostOwnedOpCatalog];
const cache = new Map<string, z.ZodType>();
function generatedSchema(key: string, side: "request" | "response"): z.ZodType {
  const id = `${key}:${side}`;
  let schema = cache.get(id);
  if (!schema) {
    const op = nativeRows.find((op) => op.key === key);
    const json = op?.[side === "request" ? "requestSchemaJson" : "responseSchemaJson"];
    if (!json) throw Error(`Missing generated ${side} schema for ${key}`);
    schema = generatedJsonSchema(JSON.parse(json));
    cache.set(id, schema);
  }
  return schema;
}
// The native wire's own types: a host op that owns a native (`rehearsal.run` owns
// `rehearsal.native-run`) answers its callers in its own public type, never through these.
export const nativeRequestSchema = <K extends HostOperationKey>(
  key: K,
): z.ZodType<HostOps[K]["request"]> =>
  generatedSchema(key, "request") as z.ZodType<HostOps[K]["request"]>;
export const nativeResponseSchema = <K extends HostOperationKey>(
  key: K,
): z.ZodType<HostOps[K]["response"]> =>
  generatedSchema(key, "response") as z.ZodType<HostOps[K]["response"]>;

/**
 * Decode a content-addressed record using the definition emitted with its C# response, or (`from:
 * "artifact"`) with the artifact metadata its operation declares.
 */
export function nativeResponseDefinitionSchema<T>(
  key: HostOperationKey,
  definition: string,
  from: "response" | "artifact" = "response",
): z.ZodType<T> {
  const op = hostOpCatalog.find((op) => op.key === key);
  const json = from === "response" ? op?.responseSchemaJson : op?.artifactSchemaJson;
  if (!json) throw Error(`Missing generated ${from} schema for ${key}`);
  const root = JSON.parse(json);
  if (!root.definitions?.[definition]) throw Error(`Missing generated definition ${definition}`);
  return generatedJsonSchema({ ...root, ...root.definitions[definition] }) as z.ZodType<T>;
}

/** JSON Schema date-time permits offsets; Zod 4.3's converter incorrectly accepts UTC only. */
export function generatedJsonSchema(json: object): z.ZodType {
  const pattern = z.toJSONSchema(z.iso.datetime({ offset: true })).pattern;
  const adapted = JSON.parse(
    JSON.stringify(json, (_key, value) => {
      if (value && typeof value === "object" && value.format === "date-time") {
        const { format: _, ...rest } = value;
        return { ...rest, pattern };
      }
      return value;
    }),
  );
  return z.fromJSONSchema(adapted);
}
