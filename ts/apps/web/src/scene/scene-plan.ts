import { paintOf } from "@pe/web-kernel/scene/grounds";
import type { Paint, PaintOf, SceneMeshes } from "@pe/web-kernel/scene/types";

/** Only these values can change prepared geometry or its render-pass partition. */
type SceneStructure = Pick<Paint, "tier" | "neighbour">;
export type ScenePlan = {
  meshes: SceneMeshes;
  roles: readonly SceneStructure[];
  semantics: string;
};
export function scenePlan(meshes: SceneMeshes, of: PaintOf | undefined): ScenePlan {
  const roles = meshes.instances.map((i): SceneStructure => {
    const p = paintOf(i, of);
    // Only stamp the flag when it is set: planPaint spreads roles over the appearance.
    return p.neighbour ? { tier: p.tier, neighbour: true } : { tier: p.tier };
  });
  return {
    meshes,
    roles,
    semantics: JSON.stringify(roles),
  };
}
export function samePlan(a: ScenePlan | undefined, b: ScenePlan): boolean {
  return a?.meshes === b.meshes && a.semantics === b.semantics;
}
/** The accepted structural plan wins over a presentation callback from a newer request. */
export function planPaint(plan: ScenePlan, appearance: PaintOf | undefined): PaintOf {
  const index = new Map(plan.meshes.instances.map((instance, i) => [instance.key, i]));
  return (instance) => {
    const i = index.get(instance.key);
    if (i === undefined) return undefined;
    return { ...appearance?.(instance), ...plan.roles[i]! };
  };
}
