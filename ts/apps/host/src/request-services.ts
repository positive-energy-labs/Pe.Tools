import { randomUUID, createHash } from "node:crypto";
import { Ajv } from "ajv";
import { Context, Effect, Layer, Schema } from "effect";
import { nativeDispatchDeclaration } from "./command-registry.ts";
import { InvalidRead } from "@pe/host-internal/read-errors";

export class ResourceConnectionOwner extends Context.Service<
  ResourceConnectionOwner,
  string | null
>()("pe/ResourceConnectionOwner") {}

/** One host generation, conservatively advanced by journal and native change observations. */
export class ReadFreshness extends Context.Service<
  ReadFreshness,
  {
    readonly current: () => string;
    readonly advance: () => void;
  }
>()("ReadFreshness") {
  static readonly layer = Layer.sync(ReadFreshness, () => {
    const incarnation = randomUUID();
    let generation = 0n;
    return {
      current: () => `${incarnation}:${generation}`,
      advance: () => {
        generation++;
      },
    };
  });
}

/** One generated JSON Schema as a Json filter, evaluated by Ajv. */
const jsonContract = (json: string) => {
  const raw = JSON.parse(json);
  delete raw.$schema;
  const ajv = new Ajv({ strict: false, allErrors: false, addUsedSchema: false });
  const validate = ajv.compile(raw);
  return Schema.Json.check(
    Schema.makeFilter((value) => {
      if (validate(value)) return true;
      const issue = validate.errors?.[0];
      return issue
        ? `Value violates the generated native contract at ${issue.instancePath || "/"} (${issue.keyword}): ${issue.message}`
        : "Value violates the generated native contract";
    }),
  );
};
type ReadSchemas = {
  request: ReturnType<typeof jsonContract>;
  response: ReturnType<typeof jsonContract>;
  version: string;
};
// The generated catalog is fixed for the process, so each key compiles once (at most one entry
// per catalog operation); a compile failure is not kept and is retried on the next read.
const compiled = new Map<string, ReadSchemas>();

/** The generated C# contract remains authority. Effect Schema owns decoding/encoding;
 * the existing Ajv engine evaluates its draft-04 constraints without a lossy translation. */
export const readSchemas = Effect.fn("ReadAdmission.schemas")(function* (key: string) {
  const hit = compiled.get(key);
  if (hit) return hit;
  const operation = nativeDispatchDeclaration(key);
  if (!operation)
    return yield* new InvalidRead({
      message: "Native read has no generated contract",
      status: 409,
      problem: "read.contract",
    });
  const schemas = yield* Effect.try({
    try: (): ReadSchemas => ({
      request: jsonContract(operation.requestSchemaJson),
      response: jsonContract(operation.responseSchemaJson),
      version: createHash("sha256").update(operation.responseSchemaJson).digest("hex"),
    }),
    catch: () =>
      new InvalidRead({
        message: "Native read contract could not be compiled",
        status: 409,
        problem: "read.contract",
      }),
  });
  compiled.set(key, schemas);
  return schemas;
});
