import { paintOf } from "@pe/web-kernel/scene/grounds";
import type { Paint, PaintOf, SceneMeshes, Tier } from "@pe/web-kernel/scene/types";

/** Only these values can change prepared geometry or its render-pass partition. */
type SceneStructure = Pick<Paint, "tier" | "neighbour">;
export type ScenePlan = {
  meshes: SceneMeshes;
  roles: readonly SceneStructure[];
  semantics: string;
};

// Only stamp `neighbour` when set: planPaint spreads roles over the appearance.
const ROLE_PLAIN: Record<Tier, SceneStructure> = {
  subject: Object.freeze({ tier: "subject" }),
  stub: Object.freeze({ tier: "stub" }),
  envelope: Object.freeze({ tier: "envelope" }),
  obstacle: Object.freeze({ tier: "obstacle" }),
  context: Object.freeze({ tier: "context" }),
};
const ROLE_NEIGHBOUR: Record<Tier, SceneStructure> = {
  subject: Object.freeze({ tier: "subject", neighbour: true }),
  stub: Object.freeze({ tier: "stub", neighbour: true }),
  envelope: Object.freeze({ tier: "envelope", neighbour: true }),
  obstacle: Object.freeze({ tier: "obstacle", neighbour: true }),
  context: Object.freeze({ tier: "context", neighbour: true }),
};
const CODE_PLAIN: Record<Tier, string> = {
  subject: "s",
  stub: "t",
  envelope: "e",
  obstacle: "o",
  context: "c",
};
const CODE_NEIGHBOUR: Record<Tier, string> = {
  subject: "S",
  stub: "T",
  envelope: "E",
  obstacle: "O",
  context: "C",
};

const instanceIndexes = new WeakMap<SceneMeshes, Map<string, number>>();
function indexOf(meshes: SceneMeshes): Map<string, number> {
  let index = instanceIndexes.get(meshes);
  if (!index) {
    index = new Map(meshes.instances.map((instance, i) => [instance.key, i]));
    instanceIndexes.set(meshes, index);
  }
  return index;
}

export function scenePlan(meshes: SceneMeshes, of: PaintOf | undefined): ScenePlan {
  const { instances } = meshes;
  const roles: SceneStructure[] = [];
  const codes: string[] = [];
  for (const instance of instances) {
    const p = paintOf(instance, of);
    roles.push(p.neighbour ? ROLE_NEIGHBOUR[p.tier] : ROLE_PLAIN[p.tier]);
    codes.push(p.neighbour ? CODE_NEIGHBOUR[p.tier] : CODE_PLAIN[p.tier]);
  }
  return {
    meshes,
    roles,
    semantics: codes.join(""),
  };
}
export function samePlan(a: ScenePlan | undefined, b: ScenePlan): boolean {
  return a?.meshes === b.meshes && a.semantics === b.semantics;
}
/** The accepted structural plan wins over a presentation callback from a newer request. */
export function planPaint(plan: ScenePlan, appearance: PaintOf | undefined): PaintOf {
  const index = indexOf(plan.meshes);
  return (instance) => {
    const i = index.get(instance.key);
    if (i === undefined) return undefined;
    return { ...appearance?.(instance), ...plan.roles[i]! };
  };
}
