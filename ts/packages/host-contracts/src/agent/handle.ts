/**
 * Handles (ADR 0042): the one minted name for a command or a read. Frozen before wave 0 of kernel
 * crusade 2 (docs/features/routes/CONTRACTS.md, "Handles, reads, bindings, projection"). The shapes
 * are final; `handle()` reads K1's generated table, K3 fills `contract()`.
 */
import { z } from "zod";
import { hostOpCatalog } from "../../generated/host-catalog.generated.ts";
import type { hostOpSafety } from "../../generated/host-ops.generated.ts";
import {
  nativeReadInput,
  nativeReadValue,
  type NativeArgs,
  type NativeValue,
} from "./native-output-read.ts";
import type { HostOperationKey } from "../operation-types.ts";
import { nativeAxes, type CatalogAxes } from "./catalog.ts";
import type { SubjectKeyKind } from "./subject-ref.ts";
import { statelessReadResponse, type ReadingLoad, type StatelessRead } from "./value.ts";

import { effects, mint, type minted } from "./command-handle.ts";
export * from "./command-handle.ts";
export type RowKey = { kind: SubjectKeyKind; sub?: "port" | "field" };
export interface ReadHandle<K extends string = string, I = unknown, D = unknown> {
  readonly [minted]: true;
  readonly key: K;
  readonly input: z.ZodType<I>;
  /** Not in the frozen text: the host's `body()` decodes a body's result with it. */
  readonly data: z.ZodType<D>;
  readonly output: z.ZodType<StatelessRead<D>>;
  /** Joined from `uses`: effect max, cost max, touches union. */
  readonly axes: CatalogAxes;
  /** Dotted collection path to its row key; an unnamed collection is unkeyed. */
  readonly keyedBy: Readonly<Record<string, RowKey>>;
  readonly demand?: "mount" | "explicit";
  readonly load?: ReadingLoad;
}
/** A read handle with its input and data erased: what a registry or a `uses` list holds. */
export type AnyReadHandle = Pick<ReadHandle, typeof minted | "key" | "axes">;
/** Keep schema outputs named at declaration boundaries, including recursive JSON. */
export interface ReadContract<
  K extends string,
  I extends z.ZodType<z.output<I>>,
  D extends z.ZodType,
> extends ReadHandle<K, z.output<I>, z.output<D>> {
  readonly input: I;
}
const costs = ["Cheap", "Bounded", "Expensive", "Mutation"] as const;
type Safety = typeof hostOpSafety;
/** The generated effect admits Read and TransactRead keys. */
export type CatalogReadKey = {
  [K in keyof Safety]: Safety[K] extends { effect: "Read" } | { effect: "TransactRead" }
    ? K
    : never;
}[keyof Safety] &
  HostOperationKey;
/**
 * Catalog Reads Revit declares `Internal = true`: its `OpCallGate.Require` refuses them unless the
 * call carries the derived command (or route) that owns them, so no plain read surface can reach one.
 */
export type InternalReadKey = {
  [K in CatalogReadKey]: Safety[K] extends { internal: true } ? K : never;
}[CatalogReadKey];
/** Catalog Reads any read surface may call without derived-command provenance. */
export type PublicReadKey = Exclude<CatalogReadKey, InternalReadKey>;
/**
 * The derived-command provenance a native read must carry: an internal Read names its owner, so
 * `null` (or nothing) does not compile for one; every other Read may say `null`.
 */
export type NativeVia<K extends CatalogReadKey> = NativeViaTable[K];
// A lookup rather than a bare conditional so a door generic over `PublicReadKey` can still pass `null`.
type NativeViaTable = {
  [K in CatalogReadKey]: K extends InternalReadKey ? string : string | null;
};
// Only `native()` writes this table, under the handle's own key, so the key says which handle it is.
const nativeHandles = new Map<string, AnyReadHandle>();
const mintedFor = <K extends CatalogReadKey>(
  h: AnyReadHandle | undefined,
  key: K,
): h is ReadHandle<K, NativeArgs<K>, NativeValue<K>> => h?.key === key;
/**
 * A catalog Read as a handle; refuses every other key, as the host's native door does. Its input is
 * the native read's whole input (request, target, and a retained body's version and role) and its
 * data is `{ body, version }`, so `ctx.read(native(key), args)` is the one native door.
 */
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
/** Whether a dotted path names a row collection (an array or a record) in a data schema. */
function rows(schema: z.ZodType, path: readonly string[]): boolean {
  // The public `def`, read member by member and checked: a wrapper has `innerType`, an intersection
  // `left` and `right`, a union `options`, an object `shape`. A member that is no schema is not followed.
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
/** The keys a contract said it uses; the host joins them to bodies when the read registers. */
export const usesOf = (h: AnyReadHandle): readonly string[] => used.get(h) ?? [];
/**
 * A route read's contract: schemas the browser and the host share, axes joined from what it uses.
 * `input` is the host's input, `target` included; the browser door supplies `target` from the mount.
 * Effect, cost and touches join. Subject and cardinality do not: a read with no document says so
 * with `subject`, and otherwise it is one value about the Document.
 */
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
    // A read that uses nothing native keeps the axes `valueRead` gave every host read.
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
