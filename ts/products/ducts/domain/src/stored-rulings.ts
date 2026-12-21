import { ductsDesign, type DuctsDesign } from "@pe/ducts-contract/system-work";
import { neutralFansWork } from "@pe/ducts-contract/fans/fans";
import { elementSubject } from "./work-subject.ts";
import type { DuctSnapshot } from "./types.ts";

/** The verdicts the store keeps: `ignore` only. Any other edit verdict stays Work's. */
export const STORED_VERDICTS = ["ignore"] as const;
/** The roles the store keeps: both, since a role is proposed and a ruling may confirm either. */
export const isRole = (role: string | undefined | null): role is "fan" | "passive" =>
  role === "fan" || role === "passive";
export const keeps = (verdict: string | undefined | null) =>
  (STORED_VERDICTS as readonly string[]).includes(verdict ?? "");

const EMPTY = ductsDesign(null, neutralFansWork);
const memo = new WeakMap<object, WeakMap<object, WeakMap<object, DuctsDesign>>>();
const NO_STORE = {};

/** The Work as every reader sees it: stored rulings under Work's own deltas. Identity-stable. */
export function withStoredRulings(
  doc: DuctsDesign | null,
  store: DuctSnapshot["store"],
  snapshot: { readonly nodes: readonly { readonly id: number; readonly uniqueId: string }[] },
): DuctsDesign | null {
  const verdicts = Object.entries(store?.verdicts ?? {});
  const roles = Object.entries(store?.roles ?? {}).flatMap(([id, value]) => {
    const node = snapshot.nodes.find((n) => n.uniqueId === id);
    return node ? [[elementSubject(node), value] as const] : [];
  });
  const deletes = Object.values(doc?.assumptions ?? {}).some((cell) => cell.edit?.delete);
  if (!verdicts.length && !roles.length && !deletes) return doc;
  const base = doc ?? EMPTY;
  const bySnapshot = memo.get(base) ?? memo.set(base, new WeakMap()).get(base)!;
  const byStore =
    bySnapshot.get(snapshot) ?? bySnapshot.set(snapshot, new WeakMap()).get(snapshot)!;
  const hit = byStore.get(store ?? NO_STORE);
  if (hit) return hit;
  const assumptions = Object.fromEntries(
    Object.entries(base.assumptions).map(([key, cell]) => [
      key,
      cell.edit?.delete ? { ...cell, edit: null } : cell,
    ]),
  );
  // Model-store rulings are calculation inputs, never persisted Work edits. They have no caller
  // stamp: retain that absence rather than inventing an author for evidence read from the model.
  const storedAssumptions = Object.fromEntries(
    verdicts
      .filter(([key, { verdict }]) => keeps(verdict) && !base.assumptions[key]?.edit)
      .map(([key, { verdict }]) => [
        key,
        {
          ...base.assumptions[key],
          edit: { value: { kind: "verdict", verdict: verdict as "ignore" } },
        },
      ]),
  );
  const storedRoles = Object.fromEntries(
    roles
      .filter(([id, { role }]) => isRole(role) && !base.roles[id]?.edit)
      .map(([id, { role }]) => [
        id,
        {
          ...base.roles[id],
          edit: { value: { role } },
        },
      ]),
  );
  const effective = {
    ...base,
    assumptions: { ...assumptions, ...storedAssumptions },
    roles: { ...base.roles, ...storedRoles },
  } as DuctsDesign;
  byStore.set(store ?? NO_STORE, effective);
  return effective;
}
