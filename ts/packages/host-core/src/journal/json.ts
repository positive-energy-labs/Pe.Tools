import type { WorkKey, WorkPath } from "@pe/host-contracts/agent";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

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

export const sameJson = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);

export const valueAt = (root: unknown, path: WorkPath): unknown =>
  path.reduce<unknown>(
    (node, segment) =>
      Array.isArray(node) || isRecord(node)
        ? (node as Record<string | number, unknown>)[segment]
        : undefined,
    root,
  );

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
  else (base as Record<string | number, unknown>)[head] = next;
  return base;
}

export function changedPaths(a: unknown, b: unknown, at: WorkPath = []): WorkPath[] {
  if (isRecord(a) && isRecord(b)) {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    return [...keys].sort().flatMap((key) => changedPaths(a[key], b[key], [...at, key]));
  }
  return sameJson(a, b) ? [] : [at];
}

export const overlaps = (a: WorkPath, b: WorkPath) =>
  a.slice(0, Math.min(a.length, b.length)).every((segment, i) => segment === b[i]);

export const workAddress = (key: WorkKey): string =>
  key.binding === "document"
    ? `${key.route}/document:${key.target}`
    : `file:${key.file.home}/${key.file.path}`;
