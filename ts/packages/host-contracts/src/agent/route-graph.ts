interface SplitOptions {
  minSize?: number;
  maxSize?: number;
  minOtherSize?: number;
  lips?: number;
  grow?: { share: number; upTo: number };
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

export type GraphJsonValue =
  | null
  | boolean
  | number
  | string
  | readonly GraphJsonValue[]
  | { readonly [key: string]: GraphJsonValue };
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
