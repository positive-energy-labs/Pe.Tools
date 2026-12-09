/**
 * The pure half of the editor: Ajv judges a document against a C#-owned schema, each violation is
 * addressed to the syntax node its pointer names, and the same schema answers what may be typed where.
 * No CodeMirror view here, so `problemsOf` runs before or without a mount (B8).
 */
import { jsonLanguage } from "@codemirror/lang-json";
import type { SyntaxNode } from "@lezer/common";
import { Ajv, type ErrorObject, type ValidateFunction } from "ajv";

export type Problem = { path: string; message: string; from?: number; to?: number };
export type OptionSource = (key: string) => readonly string[] | undefined;
export type Shape = Record<string, unknown>;
export type Slice = (from: number, to: number) => string;

export const isNode = (v: unknown): v is Shape =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const VALUE = new Set(["Object", "Array", "String", "Number", "True", "False", "Null"]);
const keyOf = (s: Slice, n: SyntaxNode | null) => {
  try {
    return n ? String(JSON.parse(s(n.from, n.to))) : undefined;
  } catch {
    return undefined;
  }
};

/** Two-space JSON that never throws: a cycle, a bigint or a bare `undefined` reads as a word (B19). */
export function stringify(value: unknown): string {
  const up: object[] = [];
  return (
    JSON.stringify(
      value,
      function (this: object, _key, v: unknown) {
        if (typeof v === "bigint") return `${v}n`;
        if (typeof v !== "object" || v === null) return v;
        while (up.length && up.at(-1) !== this) up.pop();
        return up.includes(v) ? "[circular]" : (up.push(v), v);
      },
      2,
    ) ?? String(value)
  );
}

// COHESION default: these options are the host's settings options (`apps/host/src/settings.ts`), not
// yet exported from `@pe/host-contracts`; a UI base that may leave the repo does not import the host.
// `validateFormats: false` says what the host does silently: C#'s `int32` is no Ajv format, so ignored.
const base = { strict: false, validateFormats: false } as const;
const ajv = new Ajv({ ...base, allErrors: true, allowUnionTypes: true });
const defaults = new Ajv({ ...base, useDefaults: true });
const read = new Map<string, { root: Shape; check: ValidateFunction } | Error>();
/** C# stamps draft-04, whose meta-schema Ajv refuses; like the host, compile it as Ajv's default draft. */
export function schemaOf(text: string) {
  let hit = read.get(text);
  if (!hit) {
    try {
      const { $schema: _, ...root } = JSON.parse(text) as Shape;
      hit = { root, check: ajv.compile(root) };
    } catch (e) {
      hit = e instanceof Error ? e : new Error(String(e));
    }
    read.set(text, hit);
  }
  return hit;
}

const propOf = (s: Slice, obj: SyntaxNode, key: string) =>
  obj.getChildren("Property").find((p) => keyOf(s, p.getChild("PropertyName")) === key);

/** The syntax node a JSON pointer names, or the deepest one the document still holds (B4). */
function nodeAt(s: Slice, node: SyntaxNode, pointer: string): SyntaxNode {
  for (const raw of pointer.split("/").slice(1)) {
    const seg = raw.replaceAll("~1", "/").replaceAll("~0", "~");
    const next =
      node.name === "Object" ? propOf(s, node, seg)?.lastChild : valuesOf(node)[Number(seg)];
    if (!next || !VALUE.has(next.name)) break;
    node = next;
  }
  return node;
}
function valuesOf(n: SyntaxNode) {
  const out: SyntaxNode[] = [];
  for (let c = n.name === "Array" ? n.firstChild : null; c; c = c.nextSibling)
    if (VALUE.has(c.name)) out.push(c);
  return out;
}

/** Keys and indexes from the document root down to `node`. */
export function pathOf(s: Slice, node: SyntaxNode): string[] {
  const path: string[] = [];
  for (let at = node; at.parent; at = at.parent) {
    const up = at.parent;
    if (up.name === "Property" && at.name !== "PropertyName")
      path.unshift(keyOf(s, up.getChild("PropertyName")) ?? "");
    if (up.name === "Array" && VALUE.has(at.name))
      path.unshift(String(valuesOf(up).findIndex((n) => n.from === at.from)));
  }
  return path;
}

/**
 * A union reports only the branch the value came closest to (B5). Generated schemas wrap every
 * optional object as `oneOf [null, $ref]`, and Ajv reports the union, the null branch and the real
 * branch; the union word and the null branch go whenever another error explains the same value.
 */
const echo = (e: ErrorObject) =>
  e.keyword === "oneOf" ||
  e.keyword === "anyOf" ||
  (e.keyword === "type" && e.params.type === "null");
const prune = (errors: ErrorObject[]) =>
  errors.filter(
    (e) =>
      !echo(e) ||
      !errors.some((o) => !echo(o) && `${o.instancePath}/`.startsWith(`${e.instancePath}/`)),
  );

const said = (e: ErrorObject) =>
  e.keyword === "additionalProperties"
    ? "unknown property"
    : e.keyword === "required"
      ? `missing "${e.params.missingProperty}"`
      : e.keyword === "enum"
        ? `must be one of ${(e.params.allowedValues as unknown[]).map((v) => JSON.stringify(v)).join(", ")}`
        : (e.message ?? e.keyword);

/**
 * Every problem in one document: a syntax failure alone, else each schema violation. Blank text is
 * no request, not an invalid one (`ops/form.tsx` sends none). An unknown key's path is the key's own
 * pointer, which is what a head prints (COHESION: F1's path, B4 amended).
 */
export function problemsOf(text: string, schema?: string): readonly Problem[] {
  if (!text.trim()) return [];
  const s: Slice = (a, b) => text.slice(a, b);
  const top = jsonLanguage.parser.parse(text).topNode;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (e) {
    let at = -1;
    top.toTree().iterate({ enter: (n) => void (at < 0 && n.type.isError && (at = n.from)) });
    const from = Math.max(at, 0);
    return [{ path: "", message: (e as Error).message, from, to: Math.min(from + 1, text.length) }];
  }
  const read = schema ? schemaOf(schema) : undefined;
  if (read instanceof Error) return [{ path: "", message: `schema unreadable: ${read.message}` }];
  if (!read || read.check(value)) return [];
  const root = top.firstChild ?? top;
  return prune(read.check.errors ?? [])
    .map((e) => {
      const node = nodeAt(s, root, e.instancePath);
      const extra = e.keyword === "additionalProperties" && String(e.params.additionalProperty);
      const key = extra !== false && propOf(s, node, extra)?.getChild("PropertyName");
      const path =
        extra === false
          ? e.instancePath
          : `${e.instancePath}/${extra.replaceAll("~", "~0").replaceAll("/", "~1")}`;
      const span =
        key || (e.keyword === "required" ? { from: node.from, to: node.from + 1 } : node);
      return { path, message: said(e), from: span.from, to: span.to };
    })
    .sort((a, b) => a.from - b.from);
}

/** Follow local `$ref`s and fold composed branches into one shape; a `null` branch is never the shape. */
export function settle(root: Shape, node: unknown, depth = 0): Shape | undefined {
  if (!isNode(node) || depth > 16) return undefined;
  if (typeof node.$ref === "string")
    return settle(
      root,
      node.$ref
        .slice(2)
        .split("/")
        .reduce<unknown>((n, k) => (isNode(n) ? n[k] : n), root),
      depth + 1,
    );
  return (["allOf", "anyOf", "oneOf"] as const)
    .flatMap((k) => (Array.isArray(node[k]) ? (node[k] as unknown[]) : []))
    .map((b) => settle(root, b, depth + 1))
    .filter((b): b is Shape => !!b && b.type !== "null")
    .reduce<Shape>(
      (a, b) => ({
        ...b,
        ...a,
        properties: { ...(b.properties as Shape), ...(a.properties as Shape) },
      }),
      node,
    );
}

/** The schema governing one document path. An array's items inherit the array's `x-options` (B11). */
export const schemaAt = (root: Shape, path: readonly string[]) =>
  path.reduce<Shape | undefined>(
    (n, seg) => {
      if (!n) return undefined;
      if (isNode(n.properties) && seg in n.properties) return settle(root, n.properties[seg]);
      const item = settle(root, n.items);
      return item && { "x-options": n["x-options"], ...item };
    },
    settle(root, root),
  );

/** Starting text: the example if it parses, else `{}`, with the schema's declared defaults filled in. */
export function seedText(schema?: string, example?: string): string {
  let value: unknown = {};
  try {
    value = example ? JSON.parse(example) : {};
  } catch {
    // An example that does not parse seeds `{}`.
  }
  const read = schema ? schemaOf(schema) : undefined;
  if (read && !(read instanceof Error)) defaults.compile(read.root)(value);
  return stringify(value);
}
