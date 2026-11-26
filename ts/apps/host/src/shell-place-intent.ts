import { isDeepStrictEqual } from "node:util";
import {
  canonicalPlace,
  THREAD_TABS_MAX,
  type DocumentLineageEvent,
  type PlaceAct,
  type PlaceCommit,
  type ShellActRefusal,
  type ThreadTab,
} from "@pe/agent-contracts";
import { moveTab, placeUrl } from "./shell-lineage.ts";

export type AdmittedRoutes = () => readonly { key: string; address: string }[];

export function canonicalHostPlace(route: string, link: string, admittedRoutes?: AdmittedRoutes) {
  return canonicalPlace(route, link, admittedRoutes?.().find(({ key }) => key === route)?.address);
}

function keepSavedTarget(
  prior: ThreadTab,
  link: string,
  journal: readonly DocumentLineageEvent[],
  openKeys: ReadonlySet<string>,
) {
  const kept = placeUrl(prior.link)?.searchParams.get("target");
  let key = placeUrl(link)?.searchParams.get("target");
  if (!kept || !key || key === kept || openKeys.has(key)) return link;

  // The address can still name a retired pin after the Place has adopted its Save As successor.
  let moved = link;
  for (const move of journal) {
    if (move.fromKey !== key) continue;
    moved = moveTab(moved, move.fromKey, move.toKey);
    key = move.toKey;
    if (key === kept) return moved;
  }
  return link;
}

export function applyPlaceIntent(
  tabs: ThreadTab[],
  act: PlaceAct,
  journal: readonly DocumentLineageEvent[] = [],
  openKeys: ReadonlySet<string> = new Set(),
  admittedRoutes?: AdmittedRoutes,
):
  | (Omit<Extract<PlaceCommit, { kind: "place-saved" }>, "bases"> & { tabs: ThreadTab[] })
  | (Omit<Extract<PlaceCommit, { kind: "place-closed" }>, "bases"> & { tabs: ThreadTab[] })
  | ShellActRefusal {
  if (act.kind === "close-place") {
    const index = tabs.findIndex(({ id }) => id === act.prior.id);
    const current = tabs[index];
    if (!current) return { kind: "place-closed", next: null, tabs };
    if (!isDeepStrictEqual(current, act.prior)) return { kind: "refused", reason: "stale-basis" };
    const rest = tabs.filter(({ id }) => id !== current.id);
    return {
      kind: "place-closed",
      next: rest[Math.min(index, rest.length - 1)] ?? null,
      tabs: rest,
    };
  }
  const canonical =
    act.kind === "enroll-place"
      ? canonicalHostPlace(act.place.route, act.place.link, admittedRoutes)
      : canonicalHostPlace(act.prior.route, act.link, admittedRoutes);
  if (!canonical.ok)
    return { kind: "refused", reason: "invalid-place-link", error: canonical.error };

  if (act.kind === "enroll-place") {
    const { mode } = act;
    const place = { ...act.place, link: canonical.link };
    const exact = (row: ThreadTab) => row.route === place.route && row.link === place.link;
    const sameId = tabs.find(({ id }) => id === place.id);
    if (sameId && !exact(sameId)) return { kind: "refused", reason: "stale-basis" };
    const existing = sameId ?? (mode === "reuse" ? tabs.find(exact) : undefined);
    if (existing) return { kind: "place-saved", place: existing, tabs };
    if (tabs.length >= THREAD_TABS_MAX) return { kind: "refused", reason: "place-limit" };
    return { kind: "place-saved", place, tabs: [...tabs, place] };
  }

  const current = tabs.find(({ id }) => id === act.prior.id);
  if (!current || current.route !== act.prior.route)
    return { kind: "refused", reason: "stale-basis" };
  if (current.link === canonical.link) return { kind: "place-saved", place: current, tabs };
  if (!isDeepStrictEqual(current, act.prior)) return { kind: "refused", reason: "stale-basis" };
  const link = keepSavedTarget(current, canonical.link, journal, openKeys);
  if (current.link === link) return { kind: "place-saved", place: current, tabs };
  const place = { ...current, link, at: act.at };
  return { kind: "place-saved", place, tabs: tabs.map((row) => (row === current ? place : row)) };
}
