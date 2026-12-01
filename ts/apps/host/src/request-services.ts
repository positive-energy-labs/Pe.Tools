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
const schemaVersion = (json: string) => createHash("sha256").update(json).digest("hex");

/** Recorded reads compare the authority's schema identity without compiling a live validator. */
export function readSchemaVersion(key: string) {
  const op = nativeDispatchDeclaration(key);
  return op ? schemaVersion(op.responseSchemaJson) : "no-contract";
}

/** Each live read-admission service compiles at most one validator pair per generated operation. */
export function createReadSchemas() {
  const compiled = new Map<string, ReadSchemas>();
  return Effect.fn("ReadAdmission.schemas")(function* (key: string) {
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
        version: schemaVersion(operation.responseSchemaJson),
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
}
