import type { z } from "zod";
import type { AppExposure, AppRouteMount, RouteSurface } from "./route-directory.ts";
/** Executable read entries supplied by product adapters. */
export interface ReadEntry<S extends z.ZodType = z.ZodType, R = unknown> {
  key: string;
  input: S;
  run(
    input: z.output<S>,
    context: {
      target: import("./target.ts").ExecutionTarget;
      work: import("./command.ts").WorkHandle | null;
    },
  ): Promise<R>;
}

interface SplitOptions {
  minSize?: number;
  maxSize?: number;
  minOtherSize?: number;
  /** Folded lips the sized side's floor holds beside `minSize`, each a rail and its seam at the
   * frame's measured tokens: a nested frame that folds that many panes to show its one. */
  lips?: number;
  /** The sized side opens at this share of the split's extent, never under `size` nor over `upTo`.
   * A size the person set still wins. The frame solve reads it; the kit's own resize opens at `size`. */
  grow?: { share: number; upTo: number };
  /** Responsive fallback, deepest split first. Omit for named leaf rails. */
  rails?: Partial<Record<"start" | "end", { title: string; collapseBelow?: number }>>;
  axis: "h" | "v";
  sized: "start" | "end";
  size: number;
}

export type LayoutNode =
  | ({ kind: "split"; id: string; children: readonly LayoutNode[] } & SplitOptions)
  | { kind: "pane"; id: string };

export const split = (
  id: string,
  options: SplitOptions,
  ...children: [LayoutNode, LayoutNode, ...LayoutNode[]]
): LayoutNode => ({ kind: "split", id, ...options, children });
export const pane = (id: string): LayoutNode => ({ kind: "pane", id });

export interface RouteDirectory {
  path: string;
  title: string;
  label: string;
  icon: string;
  category: string;
  blurb: string;
  aliases: readonly string[];
  exposure: AppExposure;
  listed: boolean;
  runtimeNeed: string;
  resume?: "document";
  satellites: readonly { to: string; label: string }[];
  surfaces: Readonly<Record<RouteSurface, AppRouteMount | false>>;
}

export type GraphJsonValue =
  | null
  | boolean
  | number
  | string
  | readonly GraphJsonValue[]
  | { readonly [key: string]: GraphJsonValue };
/** RFC 8785 serialization. Reject before hashing rather than silently erasing data. */
export function canonicalRouteJson(value: unknown): string {
  const active = new Set<object>();
  function encode(value: unknown, path: string): string {
    if (value === null) return "null";
    if (typeof value === "string") {
      if (/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(value))
        throw Error(`${path}: lone surrogate`);
      return JSON.stringify(value);
    }
    if (typeof value === "boolean") return String(value);
    if (typeof value === "number" && Number.isFinite(value)) return JSON.stringify(value);
    if (typeof value !== "object") throw Error(`${path}: not a JSON value`);
    if (active.has(value)) throw Error(`${path}: cyclic data`);
    const array = Array.isArray(value);
    if (
      !array &&
      Object.getPrototypeOf(value) !== Object.prototype &&
      Object.getPrototypeOf(value) !== null
    )
      throw Error(`${path}: not a plain JSON object`);
    active.add(value);
    const descriptors = Object.getOwnPropertyDescriptors(value);
    if (Object.getOwnPropertySymbols(value).length) throw Error(`${path}: symbol member`);
    for (const [key, descriptor] of Object.entries(descriptors)) {
      if (array && key === "length") continue;
      if (!descriptor.enumerable || !Object.hasOwn(descriptor, "value"))
        throw Error(`${path}.${key}: non-data member`);
      if (array && (!/^(0|[1-9][0-9]*)$/.test(key) || Number(key) >= value.length))
        throw Error(`${path}.${key}: extra array member`);
    }
    const result = array
      ? `[${Array.from({ length: value.length }, (_, i) => encode(descriptors[String(i)]?.value, `${path}.${i}`)).join(",")}]`
      : `{${Object.keys(descriptors)
          .sort()
          .map((key) => `${encode(key, path)}:${encode(descriptors[key]!.value, `${path}.${key}`)}`)
          .join(",")}}`;
    active.delete(value);
    return result;
  }
  return encode(value, "data");
}
