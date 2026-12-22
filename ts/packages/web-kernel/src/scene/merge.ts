import { instanceBounds } from "./geometry.ts";
import { boundsOfInstances } from "./orbit.ts";
import { SceneMeshes, type Bounds, type PaintOf, type SceneInstance } from "./types.ts";

export type SceneFrame = { frame: string; documentKey: string };
export type MergeSource = {
  meshes: SceneMeshes;
  frame: SceneFrame;
  keep?: (instance: SceneInstance) => boolean;
};
export type MergeRefusal = "no-sources" | "frame-convention-differs" | "frame-unproven";
export type MergedScene = {
  meshes: SceneMeshes;
  sourceOf: (instance: SceneInstance) => number | undefined;
  dropped: readonly number[];
  frames: "same-document" | "trusted";
};

const union = (a: Bounds, b: Bounds): Bounds => ({
  minX: Math.min(a.minX, b.minX),
  minY: Math.min(a.minY, b.minY),
  minZ: Math.min(a.minZ, b.minZ),
  maxX: Math.max(a.maxX, b.maxX),
  maxY: Math.max(a.maxY, b.maxY),
  maxZ: Math.max(a.maxZ, b.maxZ),
});

export function mergeScenes(
  sources: readonly MergeSource[],
  { trustFramesMatchAcrossDocuments = false } = {},
): ({ ok: true } & MergedScene) | { ok: false; refusal: MergeRefusal } {
  const first = sources[0];
  if (!first) return { ok: false, refusal: "no-sources" };
  if (sources.some((s) => s.frame.frame !== first.frame.frame))
    return { ok: false, refusal: "frame-convention-differs" };
  const sameDocument = sources.every((s) => s.frame.documentKey === first.frame.documentKey);
  if (!sameDocument && !trustFramesMatchAcrossDocuments)
    return { ok: false, refusal: "frame-unproven" };

  const kept = sources.map(({ meshes, keep }) => ({
    meshes,
    keep,
    list: meshes.instances.filter((i) => keep?.(i) ?? true),
  }));
  const positions = new Float32Array(
    kept.flatMap(({ list }) => list).reduce((sum, instance) => sum + instance.vertexCount, 0) * 3,
  );
  const origin = new Map<string, number>();
  const instances: SceneInstance[] = [];
  let next = 0;
  let bounds: Bounds | null = null;
  kept.forEach(({ meshes, keep, list }, source) => {
    for (const instance of list) {
      positions.set(
        meshes.positions.subarray(
          instance.firstVertex * 3,
          (instance.firstVertex + instance.vertexCount) * 3,
        ),
        next * 3,
      );
      const key = origin.has(instance.key) ? `${instance.key}#${source}` : instance.key;
      origin.set(key, source);
      instances.push({ ...instance, key, firstVertex: next });
      next += instance.vertexCount;
    }
    const own = keep ? boundsOfInstances(meshes, keep) : list.length ? meshes.bounds : null;
    if (own) bounds = bounds ? union(bounds, own) : own;
  });
  return {
    ok: true,
    // TODO: 2026-12-21 Merge cuts by source before combining clipped reads. Decoded artifacts currently carry none.
    meshes: new SceneMeshes(positions, bounds ?? first.meshes.bounds, instances),
    sourceOf: (instance) => origin.get(instance.key),
    dropped: kept.map(({ meshes, list }) => meshes.instances.length - list.length),
    frames: sameDocument ? "same-document" : "trusted",
  };
}

export const focusBox = (scenes: readonly SceneMeshes[]): Bounds | null =>
  scenes
    .map((meshes) => boundsOfInstances(meshes, (i) => i.focus))
    .reduce<Bounds | null>((all, b) => (all && b ? union(all, b) : (all ?? b)), null);
export const focusReach = (b: Bounds) =>
  Math.min(b.maxX - b.minX, b.maxY - b.minY, b.maxZ - b.minZ);
export function nearFocus(meshes: SceneMeshes, focus: Bounds, reach = focusReach(focus)) {
  const near = new Set<SceneInstance>();
  for (const [instance, b] of instanceBounds(meshes)) {
    const gap = Math.hypot(
      Math.max(focus.minX - b.maxX, b.minX - focus.maxX, 0),
      Math.max(focus.minY - b.maxY, b.minY - focus.maxY, 0),
      Math.max(focus.minZ - b.maxZ, b.minZ - focus.maxZ, 0),
    );
    if (instance.focus || gap <= reach) near.add(instance);
  }
  return (instance: SceneInstance) => near.has(instance);
}

const meets = (a: Bounds, b: Bounds) =>
  a.minX <= b.maxX &&
  b.minX <= a.maxX &&
  a.minY <= b.maxY &&
  b.minY <= a.maxY &&
  a.minZ <= b.maxZ &&
  b.minZ <= a.maxZ;
export function obstaclesOf(meshes: SceneMeshes, old: Bounds, now: Bounds): ReadonlySet<string> {
  const linked = (i: SceneInstance) => !i.focus && i.linkInstanceId !== null;
  return new Set(
    [...instanceBounds(meshes, linked)].flatMap(([i, b]) =>
      linked(i) && meets(b, old) && !meets(b, now) ? [i.key] : [],
    ),
  );
}

export const CHANGE = { after: 0, before: 1 } as const;
export const beforeKeep = (instance: SceneInstance) => instance.focus;
export const changePaint =
  (sourceOf: MergedScene["sourceOf"], obstacles: ReadonlySet<string> = new Set()): PaintOf =>
  (instance) =>
    sourceOf(instance) === CHANGE.before
      ? { tier: "stub", neighbour: true }
      : {
          tier: instance.focus ? "subject" : obstacles.has(instance.key) ? "obstacle" : "context",
        };
