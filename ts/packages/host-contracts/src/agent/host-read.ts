import type { EntryContract } from "./route-types.ts";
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
  endpoint?: PeRouteId;
  request(args: unknown, target?: ExecutionTarget): object;
}

/** A host read handle. Importing a route on the host never loads browser transport. */
export function hostRead<K extends string, S extends z.ZodRawShape, D>(
  contract: ReadHandle<K, z.output<z.ZodObject<S>>, D> & { input: z.ZodObject<S> },
): HostRead & { input: z.ZodObject<Omit<S, "target">>; output: z.ZodType<StatelessRead<D>> };
export function hostRead<K extends string, I, D>(
  contract: ReadHandle<K, I, D>,
): HostRead & { input: z.ZodType<I>; output: z.ZodType<StatelessRead<D>> };
export function hostRead<K extends string, D>(
  contract: ReadHandle<K, unknown, D>,
): HostRead & { output: z.ZodType<StatelessRead<D>> } {
  const { key } = contract;
  let input: z.ZodType = contract.input;
  if (contract.input instanceof z.ZodObject && "target" in contract.input.shape) {
    const { target: _target, ...shape } = contract.input.shape;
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
  };
}
