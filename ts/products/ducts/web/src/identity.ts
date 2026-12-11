import type { Many } from "@pe/host-contracts/agent";
import { subjectCode, subjectOf, type SubjectRefCode } from "@pe/host-contracts/agent/subject-ref";
import { elementIndex } from "@pe/web-kernel/element-index";
import { openSet } from "@pe/web-kernel/shell/subject-set";
import type { FanScope } from "@pe/ducts-contract/fan-scope.neutral";
export { fanScopeSchema, fanSystems, type FanScope } from "@pe/ducts-contract/fan-scope.neutral";
export { namesOf } from "./context.ts";
/** A duct system is the SubjectRef `system-name:<name>` (ADR 0035 rule 2). */
export const systemCode = (name: string) => subjectCode({ keyKind: "system-name", key: name });
export const activeName = (value: Many<SubjectRefCode>, roster: readonly string[]) => {
  const id = openSet((id: SubjectRefCode) => id, roster.map(systemCode)).active(value);
  return id ? String(subjectOf(id).key) : "";
};
export type DuctsDestination =
  | { kind: "route" }
  | { kind: "rule"; key: string }
  | { kind: "subject"; code: SubjectRefCode };
/** Place carry fields for cross-product links: reads `place.search` (and `target`), never raw URL query fields. */
export function linkSearch(
  target: { readonly kind: string; readonly key?: string } | null | undefined,
  search?: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
  return {
    ...(target?.kind === "document" && target.key ? { target: target.key } : {}),
    ...search,
  };
}

export function ductsLink(
  ids: readonly string[] | FanScope | null,
  search: Readonly<Record<string, unknown>>,
  destination: DuctsDestination = { kind: "route" },
) {
  const params = new URLSearchParams();
  for (const key of ["target", "fixture", "thread"])
    if (typeof search[key] === "string") params.set(key, search[key]);
  const fan =
    ids && "uniqueId" in ids ? { uniqueId: ids.uniqueId, portIndex: ids.portIndex } : null;
  params.set("fan", JSON.stringify(fan));
  params.set(
    "system",
    JSON.stringify({ kind: "ids", ids: Array.isArray(ids) ? ids.map(systemCode) : [] }),
  );
  // A rule is a route attention place, never a SubjectRef (ADR 0035 rule 9).
  if (destination.kind === "rule")
    params.set("selected", JSON.stringify([{ kind: "focus", id: `rule:${destination.key}` }]));
  // An element SubjectRef is the attention key /ducts selects on arrival (`elementKey`).
  if (destination.kind === "subject")
    params.set("selected", JSON.stringify([{ kind: "focus", id: destination.code }]));
  return `/duct-systems?${params}`;
}

/** A snapshot's elements as the attention bus knows them (ElementId <-> UniqueId). */
type Identified = { readonly id: number; readonly uniqueId?: string | null };
export const ductElements = (
  snapshot:
    | { readonly nodes: readonly Identified[]; readonly segments: readonly Identified[] }
    | { readonly kind: string }
    | null
    | undefined,
) => elementIndex(snapshot && "nodes" in snapshot ? [...snapshot.nodes, ...snapshot.segments] : []);
