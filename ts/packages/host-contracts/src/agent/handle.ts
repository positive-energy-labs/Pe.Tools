import { z } from "zod";
import { hostOpCatalog } from "../../generated/host-catalog.generated.ts";
import type { hostOpSafety } from "../../generated/host-ops.generated.ts";
import type { HostOperationKey, HostOwnedNativeKey } from "../operation-types.ts";
import { nativeAxes, type CatalogAxes } from "./catalog.ts";
import {
  nativeReadInput,
  nativeReadValue,
  type NativeArgs,
  type NativeValue,
} from "./native-output-read.ts";
import type { SubjectKeyKind } from "./subject-ref.ts";
import { statelessReadResponse, type ReadingLoad, type StatelessRead } from "./value.ts";

import { effects, mint, type minted } from "./command-handle.ts";
export * from "./command-handle.ts";
type RowKey = { kind: SubjectKeyKind; sub?: "port" | "field" };
export interface ReadHandle<K extends string = string, I = unknown, D = unknown> {
  readonly [minted]: true;
  readonly key: K;
  readonly input: z.ZodType<I>;
  readonly data: z.ZodType<D>;
  readonly output: z.ZodType<StatelessRead<D>>;
  readonly axes: CatalogAxes;
  readonly keyedBy: Readonly<Record<string, RowKey>>;
  readonly demand?: "mount" | "explicit";
  readonly load?: ReadingLoad;
}
type AnyReadHandle = Pick<ReadHandle, typeof minted | "key" | "axes">;
export interface ReadContract<
  K extends string,
  I extends z.ZodType<z.output<I>>,
  D extends z.ZodType,
> extends ReadHandle<K, z.output<I>, z.output<D>> {
  readonly input: I;
}
const costs = ["Cheap", "Bounded", "Expensive", "Mutation"] as const;
export type Safety = typeof hostOpSafety;
export type CatalogReadKey = Exclude<
  {
    [K in keyof Safety]: Safety[K] extends { effect: "Read" } | { effect: "TransactRead" }
      ? K
      : never;
  }[keyof Safety] &
    HostOperationKey,
  HostOwnedNativeKey
>;
const nativeHandles = new Map<string, AnyReadHandle>();
const mintedFor = <K extends CatalogReadKey>(
  h: AnyReadHandle | undefined,
  key: K,
): h is ReadHandle<K, NativeArgs<K>, NativeValue<K>> => h?.key === key;
export function native<K extends CatalogReadKey>(
  key: K,
): ReadHandle<K, NativeArgs<K>, NativeValue<K>> {
  type Minted = ReadHandle<K, NativeArgs<K>, NativeValue<K>>;
  const made = nativeHandles.get(key);
  if (mintedFor(made, key)) return made;
  const op = hostOpCatalog.find((op) => op.key === key);
  if (!op || !(op.effect === "Read" || op.effect === "TransactRead"))
    throw Error(`Not a catalog Read: ${key}`);
  const { subject, touches, effect, cost, cardinality, rollsBack } = nativeAxes(op);
  const data = nativeReadValue(key);
  const result: Minted = mint({
    key,
    input: nativeReadInput(key),
    data,
    output: statelessReadResponse(data),
    axes: { subject, touches, effect, cost, cardinality, ...(rollsBack ? { rollsBack } : {}) },
    keyedBy: {},
  });
  nativeHandles.set(key, result);
  return result;
}

const highest = <T extends string>(order: readonly string[], values: readonly T[], floor: T) =>
  values.reduce((a, b) => (order.indexOf(b) > order.indexOf(a) ? b : a), floor);
function rows(schema: z.ZodType, path: readonly string[]): boolean {
  const def = schema.def;
  const part = (name: string): unknown => Reflect.get(def, name);
  const within = (child: unknown) => child instanceof z.ZodType && rows(child, path);
  if (part("innerType") !== undefined) return within(part("innerType"));
  if (part("left") !== undefined) return within(part("left")) || within(part("right"));
  const options = part("options");
  if (Array.isArray(options)) return options.some(within);
  const [head, ...rest] = path;
  if (head === undefined) return def.type === "array" || def.type === "record";
  const shape = part("shape");
  const child: unknown =
    typeof shape === "object" && shape !== null ? Reflect.get(shape, head) : undefined;
  return child instanceof z.ZodType && rows(child, rest);
}
const used = new WeakMap<AnyReadHandle, readonly string[]>();
export function contract<
  K extends string,
  I extends z.ZodType<z.output<I>>,
  D extends z.ZodType<z.output<D>>,
>(
  key: K,
  def: {
    input: I;
    data: D;
    uses: readonly (AnyReadHandle | CatalogReadKey)[];
    subject?: CatalogAxes["subject"];
    keyedBy?: Readonly<Record<string, RowKey>>;
    demand?: "mount" | "explicit";
    load?: ReadingLoad;
  },
): ReadContract<K, I, D> {
  const handles = def.uses.map((use) => (typeof use === "string" ? native(use) : use));
  const uses = handles.map((use) => use.axes);
  const touches = [...new Set(uses.flatMap((axes) => axes.touches))];
  for (const path of Object.keys(def.keyedBy ?? {}))
    if (!rows(def.data, path.split(".")))
      throw Error(`Read '${key}' keys '${path}', which is no row collection in its data`);
  const made: ReadContract<K, I, D> = mint({
    key,
    input: def.input,
    data: def.data,
    output: statelessReadResponse<z.ZodType<z.output<D>>>(def.data),
    axes: {
      subject: def.subject ?? "Document",
      touches: touches.length ? touches : ["Metadata"],
      effect: highest(
        effects,
        uses.map((axes) => axes.effect),
        "Read",
      ),
      cost: highest(
        costs,
        uses.map((axes) => axes.cost),
        "Cheap",
      ),
      cardinality: "One",
      ...(uses.some((axes) => axes.rollsBack) ? { rollsBack: true } : {}),
    },
    keyedBy: def.keyedBy ?? {},
    ...(def.demand ? { demand: def.demand } : {}),
    ...(def.load && { load: def.load }),
  });
  used.set(
    made,
    handles.map((use) => use.key),
  );
  return made;
}
