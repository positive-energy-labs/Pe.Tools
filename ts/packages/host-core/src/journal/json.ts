/** Pure JSON helpers the journal and Work share: canonical text, path reads/writes, and diffs. */
import type { WorkKey, WorkPath } from "@pe/host-contracts/agent";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** Key-sorted JSON: the one spelling an intent hash is taken over. */
export const canonicalJson = (value: unknown): string =>
  JSON.stringify(value, (_key, inner: unknown) =>
    isRecord(inner)
      ? Object.fromEntries(
          Object.keys(inner)
            .sort()
            .map((key) => [key, inner[key]]),
        )
      : inner,
  ) ?? "null";

export const sameJson = (a: unknown, b: unknown) =>
  a === undefined || b === undefined ? a === b : canonicalJson(a) === canonicalJson(b);

export const valueAt = (root: unknown, path: WorkPath): unknown =>
  path.reduce<unknown>(
    (node, segment) =>
      (Array.isArray(node) || isRecord(node)) && Object.hasOwn(node, segment)
        ? (node as Record<string | number, unknown>)[segment]
        : undefined,
    root,
  );

/** A copy of `root` with `value` at `path`; `undefined` removes the leaf. */
export function setAt(root: unknown, path: WorkPath, value: unknown): unknown {
  const [head, ...rest] = path;
  if (head === undefined) return value;
  const base: Record<string | number, unknown> | unknown[] = Array.isArray(root)
    ? [...root]
    : isRecord(root)
      ? { ...root }
      : typeof head === "number"
        ? []
        : {};
  const next = setAt((base as Record<string | number, unknown>)[head], rest, value);
  if (next === undefined && !Array.isArray(base)) delete (base as Record<string, unknown>)[head];
  else
    Object.defineProperty(base, head, {
      value: next,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  return base;
}

/** Leaf paths where `a` and `b` differ; objects recurse, arrays and scalars are leaves. */
export function changedPaths(a: unknown, b: unknown, at: WorkPath = []): WorkPath[] {
  if (isRecord(a) && isRecord(b)) {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    return [...keys].sort().flatMap((key) => changedPaths(a[key], b[key], [...at, key]));
  }
  return sameJson(a, b) ? [] : [at];
}

/** One path is a prefix of the other: an edit to either moves both. */
export const overlaps = (a: WorkPath, b: WorkPath) =>
  a.slice(0, Math.min(a.length, b.length)).every((segment, i) => String(segment) === String(b[i]));

/** The storage address of one Work (same spelling as `workKey` in `@pe/host-contracts`). */
export const workAddress = (key: WorkKey): string =>
  key.binding === "document"
    ? `${key.route}/document:${key.target}`
    : `file:${key.file.home}/${key.file.path}`;
