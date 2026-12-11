import {
  familiesRouteState,
  familyCellAddress,
  familyCellKey,
  familyCatalogProblem,
  familyCatalogRequest,
  message,
  sameValue,
  stagedFilter,
  type DocumentKey,
  type AppliedFilter,
  type FamiliesRefusal,
  type FamiliesRefusalCode,
  type RouteWriteAdmission,
} from "@pe/host-contracts/agent";

import type { OpRequestOf, OpResponseOf } from "@pe/host-contracts/operation-types";

import { resolveHostBaseUrl } from "../shared/host-config.ts";
import { HostRpcCaller } from "../shared/host-rpc-caller.ts";

/** The families loaded in the Work's document, narrowed by its scope. */
export type LoadedFamilies = (
  target: DocumentKey | null,
  scope: AppliedFilter,
) => Promise<readonly { familyName: string; types: readonly { typeName: string }[] }[]>;

/** Why the loopback could not answer: a named catalog or document problem. */
class CatalogError extends Error {
  constructor(
    readonly code: FamiliesRefusalCode,
    text: string,
    readonly families?: string[],
  ) {
    super(text);
  }
}
const catalogCode = (error: unknown) =>
  error instanceof CatalogError ? error.code : "catalog-unreachable";
const catalogParts = (error: unknown) =>
  error instanceof CatalogError && error.families ? { families: error.families } : {};

const refuse = (
  code: FamiliesRefusalCode,
  error: string,
  hint: string,
  parts: Pick<FamiliesRefusal, "cells" | "families"> = {},
): FamiliesRefusal => ({
  ok: false,
  kind: "refused",
  code,
  ...parts,
  agentHint: `${error}. ${hint}`,
});

/**
 * F-J1-7: a written cell must name a type loaded in the Work's scope, for either author.
 * Clearing a cell needs no Revit read, so an invalid key can always be withdrawn.
 */
export function familiesAdmission(loadedFamilies: LoadedFamilies): RouteWriteAdmission {
  return async (doc, patches, { scope, prior }) => {
    // Families Work is document Work: the key schema refuses a file route anywhere else.
    if (scope.binding !== "document") throw Error("Families Work binds a document");
    const work = scope;
    const parsed = familiesRouteState.schema.parse(doc);
    const { cells } = parsed;
    // F-J1-10: a staged scope a write changes names only families loaded under its own categories
    // and placement; an unknown name refuses by name. M13-1: only when this write changes it, so a
    // stale scope never blocks its own correction.
    const was = familiesRouteState.schema.parse(prior).scope;
    const written = parsed.scope.edit;
    const scopes =
      written?.value.familyNames.length && !sameValue(written, was.edit) ? [written.value] : [];
    for (const written of scopes) {
      let known: Set<string>;
      try {
        const loaded = await loadedFamilies(work.target, { ...written, familyNames: [] });
        known = new Set(loaded.map((family) => family.familyName));
      } catch (error) {
        return refuse(
          catalogCode(error),
          `The scope's family names cannot be checked against Revit: ${message(error)}`,
          "Nothing was written. Fix what this names, then write again.",
          catalogParts(error),
        );
      }
      const unknown = written.familyNames.filter((name) => !known.has(name));
      if (unknown.length)
        return refuse(
          "unknown-family",
          `the scope names ${unknown.length} famil${unknown.length > 1 ? "ies" : "y"} not loaded under its categories and placement: ${unknown.map((name) => JSON.stringify(name)).join(", ")}`,
          "Nothing was written. A scope names families by their exact loaded name, from revit.catalog.loaded-families.",
          { families: unknown },
        );
    }
    const touched = new Set(
      patches.flatMap((patch) =>
        patch.path.length && patch.path[0] !== "cells"
          ? []
          : patch.path.length >= 2
            ? [String(patch.path[1])]
            : Object.keys(cells),
      ),
    );
    const staged = [...touched].filter((key) => cells[key]?.edit != null);
    if (!staged.length) return null;
    // M13-2: a cell belongs to the staged scope.
    const keyed = stagedFilter(parsed);
    if (!keyed)
      return refuse("no-scope", "Stage a scope before staging cells", "Nothing was written.");
    let families: Awaited<ReturnType<LoadedFamilies>>;
    try {
      families = await loadedFamilies(work.target, keyed);
    } catch (error) {
      return refuse(
        catalogCode(error),
        `Family cell keys cannot be checked against Revit: ${message(error)}`,
        "Nothing was written. Fix what this names (the Work's scope, or its document open in Revit), then write again.",
        catalogParts(error),
      );
    }
    // ponytail: a same-name pair unions its types here; plan refuses that name as ambiguous.
    const types = new Map<string, Set<string>>();
    for (const family of families) {
      const known = types.get(family.familyName) ?? new Set<string>();
      for (const type of family.types) known.add(type.typeName);
      types.set(family.familyName, known);
    }
    const bad = staged.filter((key) => {
      const { familyName, typeName } = familyCellAddress(key);
      return !types.get(familyName)?.has(typeName);
    });
    if (!bad.length) return null;
    const sample = families.find((family) => family.types.length);
    return refuse(
      "unknown-family-type",
      `${bad.length} cell key(s) name no type of a family loaded in this Work's scope: ${bad.slice(0, 3).join(", ")}${bad.length > 3 ? ", ..." : ""}`,
      `Nothing was written. A key is the SubjectRef name:[\"<familyName>\",\"<typeName>\"]#field:<parameter>: familyName is a family's exact name from revit.catalog.loaded-families, never an element id, and typeName is one of that family's types${sample ? `, e.g. ${familyCellKey({ familyName: sample.familyName, typeName: sample.types[0]!.typeName, parameter: "<parameter>" })}` : ""}.`,
      { cells: bad.map(familyCellAddress) },
    );
  };
}

/** One host op call, at a document when `at` names its key. */
export type HostCall = <K extends "bridge.sessions.list" | "revit.catalog.loaded-families">(
  key: K,
  request?: OpRequestOf<K>,
  at?: { documentKey: string },
) => Promise<OpResponseOf<K>>;

const hostCall =
  (host?: string): HostCall =>
  (key, request, at) =>
    new HostRpcCaller({ hostBaseUrl: resolveHostBaseUrl(host), timeoutMs: 30_000, ...at }).call(
      key,
      request,
    );

/** Loopback to the host: the one Revit session holding the Work's document, then its catalog. */
export const hostLoadedFamilies =
  (host?: string, call: HostCall = hostCall(host)): LoadedFamilies =>
  async (target, scope) => {
    if (!target)
      throw new CatalogError("document-unavailable", "this Families Work names no document");
    const { sessions } = await call("bridge.sessions.list");
    // The catalog is read by key. The roster is counted first so a closed or duplicated document
    // is named here, in the words of this door.
    const open = sessions.flatMap((session) =>
      session.connected
        ? (session.openDocuments ?? []).flatMap((doc) =>
            doc.key === target ? [{ documentKey: target }] : [],
          )
        : [],
    );
    if (open.length !== 1)
      throw new CatalogError(
        "document-unavailable",
        open.length
          ? `${target} is open in ${open.length} Revit sessions`
          : `${target} is not open`,
      );
    const catalog = await call(
      "revit.catalog.loaded-families",
      familyCatalogRequest(scope),
      open[0],
    );
    const problem = familyCatalogProblem(catalog);
    if (problem) throw new CatalogError(problem.code, problem.message, problem.families);
    return catalog.families;
  };
