/**
 * Registry of typed read definitions served by `ReadDoor`.
 * Enforces compile-time read-only `ReadR` and optional Zod input/output decoding at the door.
 */
import { Context, Effect, Layer } from "effect";
import type { z } from "zod";
import { Refused, type ReadDefinition, type ReadR } from "../services.ts";

export interface RegisteredRead<I = unknown, O = unknown> extends ReadDefinition<I, O> {
  readonly input?: z.ZodType<I>;
  readonly output?: z.ZodType<O>;
}

export interface ReadRegistryService {
  readonly get: (key: string) => RegisteredRead<unknown, unknown> | undefined;
  readonly keys: () => ReadonlyArray<string>;
}

export class ReadRegistry extends Context.Service<ReadRegistry, ReadRegistryService>()(
  "pe/ReadRegistry",
) {
  static readonly from = (
    definitions: ReadonlyArray<RegisteredRead<any, any>>,
  ): Layer.Layer<ReadRegistry> => Layer.sync(ReadRegistry, () => makeReadRegistry(definitions));
}

export function makeReadRegistry(
  definitions: ReadonlyArray<RegisteredRead<any, any>>,
): ReadRegistryService {
  const table = new Map<string, RegisteredRead<unknown, unknown>>();
  for (const definition of definitions) {
    if (table.has(definition.key)) {
      throw new Error(`Duplicate ReadDefinition key '${definition.key}'.`);
    }
    table.set(definition.key, definition as RegisteredRead<unknown, unknown>);
  }
  return ReadRegistry.of({
    get: (key) => table.get(key),
    keys: () => [...table.keys()].sort(),
  });
}

/**
 * Define a typed, schema-decoded read whose body may only require `ReadR`
 * (compile-time guarantee: no write service tag can enter a read).
 */
export function defineRead<I, O>(spec: {
  readonly key: string;
  readonly input: z.ZodType<I>;
  readonly output?: z.ZodType<O>;
  readonly run: (input: I) => Effect.Effect<O, Refused, ReadR>;
}): RegisteredRead<I, O> {
  const execute = spec.run;
  return {
    key: spec.key,
    input: spec.input,
    ...(spec.output ? { output: spec.output } : {}),
    run: (raw: I) =>
      Effect.gen(function* () {
        const parsedInput = spec.input.safeParse(raw);
        if (!parsedInput.success) {
          return yield* new Refused({
            problem: "read.input",
            status: 400,
            message:
              parsedInput.error.issues.map((issue) => issue.message).join("; ") ||
              "Invalid read input.",
          });
        }
        const value = yield* execute(parsedInput.data);
        if (!spec.output) return value;
        const parsedOutput = spec.output.safeParse(value);
        if (!parsedOutput.success) {
          return yield* new Refused({
            problem: "read.output",
            status: 500,
            message: `Read '${spec.key}' output failed schema validation.`,
          });
        }
        return parsedOutput.data;
      }),
  };
}
