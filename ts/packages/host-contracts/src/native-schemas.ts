import { Schema } from "effect";
import { z } from "zod";
import { hostOpCatalog } from "../generated/host-catalog.generated.ts";
import type { HostOps } from "../generated/host-ops.generated.ts";
import type { HostOperationKey } from "./operation-types.ts";

const cache = new Map<string, z.ZodType>();
function generatedSchema(key: string, side: "request" | "response"): z.ZodType {
  const id = `${key}:${side}`;
  let schema = cache.get(id);
  if (!schema) {
    const op = hostOpCatalog.find((op) => op.key === key);
    const json = op?.[side === "request" ? "requestSchemaJson" : "responseSchemaJson"];
    if (!json) throw Error(`Missing generated ${side} schema for ${key}`);
    schema = generatedJsonSchema(JSON.parse(json));
    cache.set(id, schema);
  }
  return schema;
}
export const nativeRequestSchema = <K extends HostOperationKey>(
  key: K,
): z.ZodType<HostOps[K]["request"]> =>
  generatedSchema(key, "request") as z.ZodType<HostOps[K]["request"]>;
export const nativeResponseSchema = <K extends HostOperationKey>(
  key: K,
): z.ZodType<HostOps[K]["response"]> =>
  generatedSchema(key, "response") as z.ZodType<HostOps[K]["response"]>;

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

export function nativeDefinitionSchema<T>(definition: string): z.ZodType<T> {
  for (const op of hostOpCatalog) {
    const root = JSON.parse(op.responseSchemaJson);
    if (root.definitions?.[definition])
      return generatedJsonSchema({ ...root, ...root.definitions[definition] }) as z.ZodType<T>;
  }
  throw Error(`Missing generated definition ${definition}`);
}

export function generatedJsonSchema(json: object): z.ZodType {
  const pattern = z.toJSONSchema(z.iso.datetime({ offset: true })).pattern;
  const adapted = JSON.parse(
    JSON.stringify(json, (_key, value) => {
      if (value && typeof value === "object" && value.format === "date-time") {
        const { format: _, ...rest } = value;
        return { ...rest, pattern };
      }
      if (
        Array.isArray(value?.oneOf) &&
        value.oneOf.some((b: { type?: unknown }) => b?.type === "null")
      ) {
        const { oneOf, ...rest } = value;
        return { ...rest, anyOf: oneOf };
      }
      return value;
    }),
  );
  return z.fromJSONSchema(adapted);
}

export const effectDecoder = <S extends Schema.ConstraintDecoder<unknown, never>>(schema: S) =>
  z.unknown().transform((value, ctx) => {
    try {
      return Schema.decodeUnknownSync(schema)(value);
    } catch (error) {
      ctx.addIssue({
        code: "custom",
        message: error instanceof Error ? error.message : String(error),
      });
      return z.NEVER;
    }
  });
