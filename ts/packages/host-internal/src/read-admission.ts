import { Effect, Schema } from "effect";
import type { PreparedRead, ReadDescriptor } from "./request-contracts.d.ts";

const SAFE_JSON_KEY = /^[A-Za-z0-9_$.:/-]*$/;

const appendCanonical = (value: Schema.Json, out: string[]): void => {
  if (value === null) {
    out.push("null");
    return;
  }
  const kind = typeof value;
  if (kind === "string") {
    out.push(JSON.stringify(value));
    return;
  }
  if (kind === "number" || kind === "boolean") {
    out.push(JSON.stringify(value));
    return;
  }
  if (Array.isArray(value)) {
    out.push("[");
    for (let i = 0; i < value.length; i++) {
      if (i > 0) out.push(",");
      appendCanonical(value[i]!, out);
    }
    out.push("]");
    return;
  }
  const record = value as Schema.JsonObject;
  const keys = Object.keys(record);
  if (keys.length > 1) keys.sort();
  out.push("{");
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]!;
    if (i > 0) out.push(",");
    out.push(SAFE_JSON_KEY.test(key) ? `"${key}":` : `${JSON.stringify(key)}:`);
    appendCanonical(record[key]!, out);
  }
  out.push("}");
};

/** Stable JSON: object key order is irrelevant, array order is part of identity. */
export function canonicalJson(value: Schema.Json): string {
  const out: string[] = [];
  appendCanonical(value, out);
  return out.join("");
}

/** Only admission mints the frozen nominal type. Inputs cross their operation Schema first. */
export const prepareRead = Effect.fn("ReadAdmission.prepare")(function* <A>(
  descriptor: Omit<ReadDescriptor, "normalizedInput">,
  input: unknown,
  request: Schema.Codec<Schema.Json>,
  response: Schema.Codec<A, unknown>,
) {
  const decoded = yield* Schema.decodeUnknownEffect(request)(input);
  const encoded = yield* Schema.encodeEffect(request)(decoded);
  const normalizedInput = canonicalJson(yield* Schema.decodeUnknownEffect(Schema.Json)(encoded));
  // The private declaration brand has no public constructor. This is its sole mint.
  return Object.freeze({
    descriptor: Object.freeze({
      ...descriptor,
      normalizedInput,
      operation: Object.freeze({ ...descriptor.operation }),
      processIncarnation: Object.freeze({ ...descriptor.processIncarnation }),
      openDocumentLifetime: Object.freeze({ ...descriptor.openDocumentLifetime }),
    }),
    response,
  }) as unknown as PreparedRead<A>;
});

/** Minting requires a context-free Codec; the frozen public Schema view erases that fact. */
export const decodePreparedRead = <A>(read: PreparedRead<A>, value: unknown) =>
  Schema.decodeUnknownEffect(read.response as Schema.Codec<A, unknown>)(value);
