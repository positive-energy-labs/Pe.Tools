/**
 * Registry of typed read definitions served by `ReadDoor`.
 * Enforces compile-time read-only `ReadR` and optional Zod input/output decoding at the door.
 */
import { Context, Effect, Layer } from "effect";
import type { z } from "zod";
import type { RequestIdentity } from "../ports.ts";
import { NestedRead, Refused, type ReadR, type ReadSource } from "../services.ts";

const readBody = Symbol("pe/readBody");
export interface RegisteredRead<I = unknown, O = unknown> {
  readonly [readBody]: Run<I, O>;
  /** Checked for each caller before selection, feed cursor access or joining another evaluation. */
  readonly admit?: Effect.Effect<void, Refused, RequestIdentity>;
  readonly key: string;
  readonly input: z.ZodType<I>;
  readonly output?: z.ZodType<O>;
}

/** Internal entry point for the read door after it has acquired a shared flight. */
export const executeRead = <I, O>(read: RegisteredRead<I, O>, input: I) => read[readBody](input);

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
type Run<I, O> = (input: I) => Effect.Effect<O, Refused, ReadR>;
type ReadSpec<K, I, O> = {
  readonly key: K;
  readonly input: z.ZodType<I>;
  readonly output?: z.ZodType<O>;
  readonly run: Run<I, O>;
  readonly admit?: RegisteredRead["admit"];
};
type DefinedRead<K extends string, I, O> = RegisteredRead<I, O> & { readonly key: K };
export function defineRead<const K extends string, I, O>(
  handle: { readonly key: K; readonly input: z.ZodType<I>; readonly data: z.ZodType<O> },
  run: Run<I, NoInfer<O>>,
): DefinedRead<K, I, O> & { readonly output: z.ZodType<O> };
export function defineRead<const K extends string, I, O>(
  spec: ReadSpec<K, I, O>,
): DefinedRead<K, I, O>;
export function defineRead<const K extends string, I, O>(
  source:
    | ReadSpec<K, I, O>
    | { readonly key: K; readonly input: z.ZodType<I>; readonly data: z.ZodType<O> },
  run?: Run<I, O>,
): DefinedRead<K, I, O> {
  const spec = "data" in source ? { ...source, output: source.data, run: run! } : source;
  const execute = spec.run;
  return {
    key: spec.key,
    input: spec.input,
    ...("admit" in spec && spec.admit ? { admit: spec.admit } : {}),
    ...(spec.output ? { output: spec.output } : {}),
    [readBody]: (raw: I) =>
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

/** Evaluate a nested read through the same registry and flight as its HTTP caller. */
export const readValue = <I, O>(source: ReadSource<I, O>, input: NoInfer<I>) =>
  Effect.flatMap(NestedRead, (reads) => reads.get(source, input));
