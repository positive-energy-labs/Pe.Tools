import type { EntryContract } from "./route-types.ts";
import type { UseSource } from "./reading-source.ts";
import { z } from "zod";
import type { ExecutionTarget } from "./target.ts";
import type { PeRouteId } from "./command-catalog.ts";
import type { ReadingLoad, StatelessRead } from "./value.ts";
import type { ReadHandle } from "./handle.ts";
export interface HostRead {
  key: string;
  input: z.ZodType;
  output: z.ZodType<StatelessRead>;
  axes: EntryContract["axes"];
  readonly load?: ReadingLoad;
  fixtures?: FixtureProviders<any, unknown>;
  endpoint?: PeRouteId;
  request?(args: any, target?: ExecutionTarget): object;
  source: Omit<UseSource, "open"> & {
    provide?(name: string, args: unknown): StatelessRead | Promise<StatelessRead>;
  };
}
/**
 * A fixture's answer: its data, and which keys of a collected read it covered. A fixture whose
 * coverage is incomplete refuses, as the host's stateless door refuses an incomplete Value.
 */
type FixtureValue<D> = {
  data: D;
  coverage: {
    requested: string[];
    covered: string[];
    unknown: string[];
    refused: { keys: string[]; reason: string }[];
  };
};
type FixtureTable<I, D> = Readonly<Record<string, (args: I) => FixtureValue<D>>>;
type FixtureProviders<I, D> = FixtureTable<I, D> | (() => Promise<FixtureTable<I, D>>);

/** A host read handle. Importing a route on the host never loads browser transport. */
export function hostRead<K extends string, S extends z.ZodRawShape, D>(
  contract: ReadHandle<K, z.output<z.ZodObject<S>>, D> & { input: z.ZodObject<S> },
  fixtures?: FixtureProviders<z.output<z.ZodObject<Omit<S, "target">>>, D>,
): HostRead & { input: z.ZodObject<Omit<S, "target">>; output: z.ZodType<StatelessRead<D>> };
export function hostRead<K extends string, I, D>(
  contract: ReadHandle<K, I, D>,
  fixtures?: FixtureProviders<I, D>,
): HostRead & { input: z.ZodType<I>; output: z.ZodType<StatelessRead<D>> };
export function hostRead<K extends string, D>(
  contract: ReadHandle<K, unknown, D>,
  fixtures?: HostRead["fixtures"],
): HostRead & { output: z.ZodType<StatelessRead<D>> } {
  const { key } = contract;
  let input: z.ZodType = contract.input;
  if (contract.input instanceof z.ZodObject && "target" in contract.input.shape) {
    const { target, ...shape } = contract.input.shape;
    input = z.object(shape).clone({ ...contract.input.def, shape });
  }
  return {
    ...contract,
    input,
    endpoint: "reads.value" as const,
    request(args: z.output<typeof input>, target?: ExecutionTarget) {
      const shape = contract.input instanceof z.ZodObject ? contract.input.shape.target : undefined;
      const bound = target ?? { kind: "host" as const };
      const direct = shape instanceof z.ZodType ? shape.safeParse(bound) : undefined;
      return {
        read: key,
        args: contract.input.parse(
          shape && typeof args === "object" && args !== null
            ? {
                ...args,
                target: direct?.success
                  ? direct.data
                  : bound.kind === "document"
                    ? bound.key
                    : bound,
              }
            : args,
        ),
      };
    },
    fixtures,
    source: {
      kind: "use" as const,
      dirties: ["snapshot"],
      ...(fixtures
        ? {
            provide(name: string, args: unknown) {
              const publish = (table: FixtureTable<unknown, unknown>): StatelessRead => {
                const provider = table[name];
                if (!provider) throw Error(`No fixture '${name}' for ${key}`);
                const parsed = input.parse(args);
                const { data, coverage } = provider(parsed);
                const gaps = [
                  ...coverage.refused.map((part) => part.reason),
                  ...(coverage.unknown.length
                    ? [`Coverage unknown for ${coverage.unknown.join(", ")}`]
                    : []),
                ];
                if (gaps.length) throw Error(gaps.join("; "));
                return {
                  value: data,
                  seq: 0,
                  deps: [],
                  ranOn: { kind: "fixture", name },
                  evaluation: `fixture:${key}:${name}:${JSON.stringify(parsed)}`,
                };
              };
              return typeof fixtures === "function" ? fixtures().then(publish) : publish(fixtures);
            },
          }
        : {}),
    },
  };
}
