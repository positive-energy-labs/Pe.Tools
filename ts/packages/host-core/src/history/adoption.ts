import {
  canonicalTargetSchema,
  HOST_STAMPS,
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
  readonly base: unknown;
  readonly chosen: unknown;
  readonly current: { readonly doc: unknown; readonly revision: number };
}

export type AdoptionResolution = z.infer<
  typeof alternativeAdoptRequestSchema
>["resolutions"][number];
type AdoptionSlot = AdoptionResolution["current"];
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

const slot = (value: unknown): AdoptionSlot =>
  value === undefined ? { kind: "absent" } : { kind: "value", value: jsonValue.parse(value) };
const unslot = (value: AdoptionSlot): unknown =>
  value.kind === "absent" ? undefined : value.value;
const same = (a: unknown, b: unknown) =>
  (a === undefined) === (b === undefined) && canonicalJson(a) === canonicalJson(b);

const intent = (value: unknown) => {
  const edit = valueAt(value, ["edit"]);
  return edit && typeof edit === "object"
    ? Object.fromEntries(
        Object.entries(edit).filter(([key]) => !HOST_STAMPS.some((stamp) => stamp === key)),
      )
    : null;
};

const targetsOf = (doc: unknown): Record<string, unknown> => {
  const targets = valueAt(doc, ["targets"]);
  return targets && typeof targets === "object" && !Array.isArray(targets)
    ? (targets as Record<string, unknown>)
    : {};
};

const unitsOf = (key: WorkKey, base: unknown, chosen: unknown): WorkPath[] => {
  if (key.route !== PARAMETER_VALUES_ROUTE) return changedPaths(base, chosen);
  const before = targetsOf(base);
  const after = targetsOf(chosen);
  return [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .sort()
    .filter((target) => !same(intent(before[target]), intent(after[target])))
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
      const comparable = key.route === PARAMETER_VALUES_ROUTE ? intent : (value: unknown) => value;
      if (same(comparable(l), comparable(c))) continue;
      if (same(comparable(l), comparable(b))) next = setAt(next, path, c);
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
