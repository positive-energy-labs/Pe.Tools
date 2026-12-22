import { z } from "zod";
import { spacePinSchema, type DocumentKey } from "@pe/host-contracts/agent";
import type { HostOpResponse, OpRequestOf } from "@pe/host-contracts/operation-types";
import { explicitPeClient } from "#/host/pe-client";
import { browserAddress } from "#/route/url";

export type CompareRequest = OpRequestOf<"decision.compare">;
export type CompareResult = HostOpResponse<"decision.compare">;
export type CompareSide = CompareRequest["left"];
export type SideView = CompareResult["left"];
export type SyncImpact = HostOpResponse<"document.sync.impact">;
export type SpaceQuestion = OpRequestOf<"space.query">["question"];
export type Pin = z.output<typeof spacePinSchema>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function sideParam(side: CompareSide): string {
  switch (side.kind) {
    case "live":
      return "live";
    case "point":
      return `point:${side.pointId}`;
    case "alternative":
      return side.revision === undefined
        ? `alt:${side.alternativeId}`
        : `alt:${side.alternativeId}:${side.revision}`;
  }
}

export function parseSide(text: unknown): CompareSide | null {
  if (typeof text !== "string") return null;
  if (text === "live") return { kind: "live" };
  const [kind, id, revision, ...rest] = text.split(":");
  if (rest.length || !id) return null;
  if (kind === "point" && revision === undefined) return { kind: "point", pointId: id };
  if (kind !== "alt" || !UUID.test(id)) return null;
  if (revision === undefined) return { kind: "alternative", alternativeId: id.toLowerCase() };
  return /^\d+$/.test(revision)
    ? { kind: "alternative", alternativeId: id.toLowerCase(), revision: Number(revision) }
    : null;
}

export function compareQuery(
  document: DocumentKey,
  left: CompareSide,
  right: CompareSide,
  options: { sweep?: string | null; from?: string | null } = {},
) {
  const search = new URLSearchParams({
    target: document,
    left: sideParam(left),
    right: sideParam(right),
  });
  if (options.sweep) search.set("sweep", options.sweep);
  if (options.from) search.set("from", options.from);
  return search;
}
export function liveReturn() {
  const here = browserAddress();
  const place = here.searchParams.get("place");
  return place ? `${here.pathname}?${new URLSearchParams({ place })}` : here.pathname;
}
export const compareHref = (...args: Parameters<typeof compareQuery>) =>
  `/compare?${compareQuery(...args)}`;

export const crossingHref = (pin: string) => `/crossing?pin=${encodeURIComponent(pin)}`;

export async function callExplicit<K extends "decision.compare" | "document.sync.impact">(
  key: K,
  request: OpRequestOf<K>,
  signal?: AbortSignal,
): Promise<HostOpResponse<K>> {
  const response = await explicitPeClient.response(
    "operation.call",
    { body: { key, request } },
    { signal },
  );
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const message = z.object({ error: z.object({ message: z.string() }) }).safeParse(body).data
      ?.error.message;
    throw Error(message ?? `${key} failed (${response.status})`);
  }
  return body as HostOpResponse<K>;
}

export const pinOf = (value: unknown): Pin | null => spacePinSchema.safeParse(value).data ?? null;

const handleSchema = z.object({
  handle: z
    .object({ uniqueId: z.string().nullish(), proposal: z.string().nullish() })
    .partial()
    .nullish(),
  subject: z.object({ subjectUniqueId: z.string().nullish() }).partial().nullish(),
});
export const obstructionNames = (obstructions: readonly unknown[]) =>
  obstructions.flatMap((o) => {
    const parsed = handleSchema.safeParse(o).data;
    const id =
      parsed?.handle?.uniqueId || parsed?.subject?.subjectUniqueId || parsed?.handle?.proposal;
    return id ? [parsed?.handle?.proposal ? `${id} (proposed)` : id] : [];
  });

export function pinSweep(pin: Pin): SpaceQuestion | null {
  if (pin.measurement.by !== "host") return null;
  return {
    kind: "clearance",
    clearance: { polyline: pin.path.map((p) => [...p]), ...pin.measurement.clearance },
  };
}

const clearanceSchema = z.object({
  verdict: z.string(),
  minClearanceFt: z.number().nullish(),
  obstructions: z.array(z.unknown()).default([]),
});
export const clearanceOf = (answer: unknown) => clearanceSchema.safeParse(answer).data ?? null;

export const feet = (value: number | null | undefined) =>
  value === null || value === undefined ? "no obstruction" : `${value.toFixed(2)} ft`;

const STAMPS = new Set(["by", "at", "base", "invalid"]);
export type Leaf = { readonly path: readonly (string | number)[]; readonly value: unknown };

export function workLeaves(doc: unknown, path: readonly (string | number)[] = []): Leaf[] {
  if (Array.isArray(doc)) {
    if (!doc.length) return [{ path, value: [] }];
    return doc.flatMap((item, i) => workLeaves(item, [...path, i]));
  }
  if (doc && typeof doc === "object") {
    const entries = Object.entries(doc).filter(
      ([key]) => !(path.at(-1) === "edit" && STAMPS.has(key)),
    );
    if (!entries.length) return [{ path, value: {} }];
    return entries.flatMap(([key, value]) => workLeaves(value, [...path, key]));
  }
  return [{ path, value: doc }];
}

export const isUnset = (value: unknown) =>
  value !== null && typeof value === "object" && !Object.keys(value).length;

export const pathText = (path: readonly (string | number)[]) => path.join(" › ");
export const valueText = (value: unknown) =>
  value === null || value === undefined
    ? "blank"
    : typeof value !== "object"
      ? String(value)
      : Object.keys(value).length
        ? JSON.stringify(value)
        : "empty";

export const workName = (key: SideView["work"][number]["key"]) =>
  key.binding === "document" ? key.route : `${key.route} (${key.file.path})`;
