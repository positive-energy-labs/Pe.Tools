import type { Author } from "./author.ts";
export type RouteWriteKind = "error" | "refused" | "advisory" | "partial";

export type RouteRefusalCode = "stale_revision";

export type WorkAuthor = Author;

export type RouteRefusal = {
  ok: false;
  kind: RouteWriteKind;
  error: string;
  hint: string;
  code?: RouteRefusalCode;
  revision?: number;
};

/** Stable JSON for comparing the raw command input across retransmissions. */
export function canonicalRouteInput(input: unknown): string {
  const serialized = JSON.stringify(sortJson(input ?? {}));
  if (serialized === undefined) throw new TypeError("command input is not JSON");
  return serialized;
}

export function refuse(
  kind: RouteWriteKind,
  error: string,
  hint: string,
  code?: RouteRefusalCode,
): RouteRefusal {
  return { ok: false, kind, error, hint, ...(code ? { code } : {}) };
}

function sortJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJson);
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, sortJson(value[key])]),
  );
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
