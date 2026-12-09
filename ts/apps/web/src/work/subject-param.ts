import { useCallback, useMemo } from "react";
import type { AdmittedSubject } from "@pe/web-kernel/shell/subject";

export type OpenSetParam =
  | { readonly kind: "all" }
  | { readonly kind: "ids"; readonly ids: readonly string[] };

/** Parse an open-set subject field from a URL param (accepts JSON OpenSet, CSV, or single id). */
function parseSubjectParam(raw: string | null): OpenSetParam {
  if (!raw) return { kind: "ids", ids: [] };
  if (raw === "all") return { kind: "all" };
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && "kind" in parsed) {
      const obj = parsed as { kind?: unknown; ids?: unknown };
      if (obj.kind === "all") return { kind: "all" };
      if (obj.kind === "ids" && Array.isArray(obj.ids))
        return { kind: "ids", ids: obj.ids.filter((x): x is string => typeof x === "string") };
    }
    if (Array.isArray(parsed))
      return { kind: "ids", ids: parsed.filter((x): x is string => typeof x === "string") };
    if (typeof parsed === "string") return { kind: "ids", ids: parsed ? [parsed] : [] };
  } catch {
    /* plain text or CSV */
  }
  return {
    kind: "ids",
    ids: raw
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean),
  };
}

function formatSubjectParam(value: OpenSetParam): string | null {
  if (value.kind === "all") return JSON.stringify({ kind: "all" });
  if (!value.ids.length) return null;
  return JSON.stringify({ kind: "ids", ids: value.ids });
}

/**
 * URL-backed `AdmittedSubject` door for migrated plain routes (rooms, pods, duct-systems, fans).
 * Zero React selection state: every pick lands directly in the route's TanStack search params.
 */
export function useSubjectParam(
  paramKey: string,
  params: URLSearchParams,
  setParams: (
    patch: Readonly<Record<string, string | null | undefined>>,
    options?: { readonly replace?: boolean },
  ) => void,
  options: { readonly multiple?: boolean; readonly max?: number } = {},
) {
  const multiple = options.multiple !== false;
  const max = options.max;
  const value = useMemo(() => parseSubjectParam(params.get(paramKey)), [params, paramKey]);
  const ids = useMemo(() => (value.kind === "ids" ? value.ids : []), [value]);

  const commit = useCallback(
    (next: OpenSetParam) => {
      const bounded =
        next.kind === "ids" && max !== undefined
          ? { kind: "ids" as const, ids: next.ids.slice(0, max) }
          : next;
      setParams({ [paramKey]: formatSubjectParam(bounded) });
    },
    [paramKey, setParams, max],
  );

  const door = useMemo<AdmittedSubject>(
    () => ({
      all: () => {
        if (multiple) commit({ kind: "all" });
      },
      clear: () => commit({ kind: "ids", ids: [] }),
      toggle: (id) => {
        const key = String(id);
        if (!multiple) {
          commit(ids[0] === key ? { kind: "ids", ids: [] } : { kind: "ids", ids: [key] });
          return;
        }
        const exists = ids.includes(key);
        const next = exists ? ids.filter((item) => item !== key) : [...ids, key];
        commit({ kind: "ids", ids: next });
      },
      toggleRefusal: (id) => {
        const key = String(id);
        if (max !== undefined && !ids.includes(key) && ids.length >= max)
          return `At most ${max} open at once`;
        return null;
      },
      add: (more) => {
        const nextIds = [...new Set([...ids, ...more.map(String)])];
        commit({ kind: "ids", ids: multiple ? nextIds : nextIds.slice(-1) });
      },
      remove: (id) => {
        const key = String(id);
        commit({ kind: "ids", ids: ids.filter((item) => item !== key) });
      },
      select: (picked) => {
        const nextIds = [...new Set(picked.map(String))];
        commit({ kind: "ids", ids: multiple ? nextIds : nextIds.slice(0, 1) });
      },
      setActive: (id) => {
        const key = String(id);
        const rest = ids.filter((item) => item !== key);
        commit({ kind: "ids", ids: multiple ? [key, ...rest] : [key] });
      },
    }),
    [commit, ids, multiple, max],
  );

  return { value, ids, door, commit };
}
