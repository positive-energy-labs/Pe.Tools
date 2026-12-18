/**
 * Adoption's three-way comparison (ADR 0075 "Adopt"): for each Work an alternative changed, compare
 * the base point's Work, the alternative's chosen Work and today's live Work by target. A
 * `parameter-values` Work compares by canonical target; any other Work by each changed leaf path.
 *
 * - live still equals base: the chosen value is taken;
 * - live already equals chosen: nothing to do;
 * - otherwise both sides moved: a conflict, unless an explicit resolution names that exact live value.
 *
 * Pure: the caller publishes the merged documents together, or nothing at all.
 */
import {
  canonicalTargetSchema,
  jsonValue,
  PARAMETER_VALUES_ROUTE,
  type adoptionConflictsSchema,
  type alternativeAdoptRequestSchema,
  type CanonicalTarget,
  type WorkKey,
  type WorkPath,
} from "@pe/host-contracts/agent";
import type { z } from "zod";
import { canonicalJson, changedPaths, setAt, valueAt, workAddress } from "../journal/json.ts";

export interface AdoptionSide {
  readonly key: WorkKey;
  /** The point's Work; undefined when the point held none at this key. */
  readonly base: unknown;
  readonly chosen: unknown;
  readonly current: { readonly doc: unknown; readonly revision: number };
}

export type AdoptionResolution = z.infer<
  typeof alternativeAdoptRequestSchema
>["resolutions"][number];
type AdoptionSlot = AdoptionResolution["current"];
/** A conflict as the merge finds it; the door adds where it shows (`occurrences`, `affected`). */
export type MergedConflict = Omit<
  z.infer<typeof adoptionConflictsSchema>["conflicts"][number],
  "occurrences" | "affected"
>;
export type Merge =
  | {
      readonly kind: "merged";
      readonly puts: ReadonlyArray<{
        readonly key: WorkKey;
        readonly doc: unknown;
        readonly expectedRevision: number;
      }>;
    }
  | { readonly kind: "conflicts"; readonly conflicts: ReadonlyArray<MergedConflict> };

// Work documents are route-checked JSON: a value read out of one decodes as JSON, never asserted.
const slot = (value: unknown): AdoptionSlot =>
  value === undefined ? { kind: "absent" } : { kind: "value", value: jsonValue.parse(value) };
const unslot = (value: AdoptionSlot): unknown =>
  value.kind === "absent" ? undefined : value.value;
/** Absent and `null` stay distinct: only a present value equals a present value. */
const same = (a: unknown, b: unknown) =>
  (a === undefined) === (b === undefined) && canonicalJson(a) === canonicalJson(b);

const targetsOf = (doc: unknown): Record<string, unknown> => {
  const targets = valueAt(doc, ["targets"]);
  return targets && typeof targets === "object" && !Array.isArray(targets)
    ? (targets as Record<string, unknown>)
    : {};
};

/** What one Work compares by: each canonical target it changed, else each changed leaf. */
const unitsOf = (key: WorkKey, base: unknown, chosen: unknown): WorkPath[] => {
  if (key.route !== PARAMETER_VALUES_ROUTE) return changedPaths(base, chosen);
  const before = targetsOf(base);
  const after = targetsOf(chosen);
  return [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .sort()
    .filter((target) => !same(before[target], after[target]))
    .map((target) => ["targets", target]);
};

const targetAt = (key: WorkKey, ...values: unknown[]): CanonicalTarget | null => {
  if (key.route !== PARAMETER_VALUES_ROUTE) return null;
  for (const value of values) {
    const parsed = canonicalTargetSchema.safeParse(valueAt(value, ["target"]));
    if (parsed.success) return parsed.data;
  }
  return null;
};

const resolutionFor = (
  resolutions: ReadonlyArray<AdoptionResolution>,
  key: WorkKey,
  path: WorkPath,
) =>
  resolutions.find(
    (r) =>
      workAddress(r.work) === workAddress(key) && canonicalJson(r.path) === canonicalJson(path),
  );

export function mergeAdoption(
  sides: ReadonlyArray<AdoptionSide>,
  resolutions: ReadonlyArray<AdoptionResolution>,
): Merge {
  const conflicts: MergedConflict[] = [];
  const puts: { key: WorkKey; doc: unknown; expectedRevision: number }[] = [];
  for (const { key, base, chosen, current } of sides) {
    let next = current.doc;
    for (const path of unitsOf(key, base, chosen)) {
      const b = valueAt(base, path);
      const c = valueAt(chosen, path);
      const l = valueAt(current.doc, path);
      if (same(l, b)) next = setAt(next, path, c);
      else if (same(l, c)) continue;
      else {
        const resolved = resolutionFor(resolutions, key, path);
        if (resolved && same(unslot(resolved.current), l)) {
          const take = resolved.take;
          if (take.kind !== "current")
            next = setAt(next, path, take.kind === "chosen" ? c : unslot(take.value));
        } else
          conflicts.push({
            work: key,
            path: [...path],
            target: targetAt(key, c, b, l),
            base: slot(b),
            chosen: slot(c),
            current: slot(l),
          });
      }
    }
    if (next !== undefined && !same(next, current.doc))
      puts.push({ key, doc: next, expectedRevision: current.revision });
  }
  return conflicts.length > 0 ? { kind: "conflicts", conflicts } : { kind: "merged", puts };
}
