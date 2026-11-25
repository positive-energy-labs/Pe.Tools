/**
 * One drawable scene derived from several decoded ones (a change picture: the same element from two
 * versions of a model against its neighbours). A derived view, never a second writable scene state:
 * the sources stay the authority and the merge is recomputed from them.
 */
import { boundsOfInstances } from "./orbit.ts";
import { SceneMeshes, type Bounds, type PaintOf, type SceneInstance } from "./types.ts";

/** What a decoded scene says about its coordinate frame (PSC1 `evidence`). `frame` names the
 * convention (`host-internal-ft`), not an origin: it is the same word for every document. */
export type SceneFrame = { frame: string; documentKey: string };
export type MergeSource = {
  meshes: SceneMeshes;
  frame: SceneFrame;
  /** Which of this source's instances are drawn; absent keeps all. Drops are counted (ADR 0025). */
  keep?: (instance: SceneInstance) => boolean;
};
export type MergeRefusal = "no-sources" | "frame-convention-differs" | "frame-unproven";
export type MergedScene = {
  meshes: SceneMeshes;
  /** The index in `sources` a merged instance came from. */
  sourceOf: (instance: SceneInstance) => number | undefined;
  /** Per source, how many instances `keep` removed. */
  dropped: readonly number[];
  /** `same-document`: one document's internal frame, proven. `trusted`: the caller's word. */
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

/**
 * Concatenate the kept instances of each source, rebasing every vertex range. Earlier sources keep
 * their keys; a later instance whose key is already taken (the same element in another version)
 * becomes `<key>#<source index>`.
 *
 * Frames: one `documentKey` proves one internal frame. Across documents PSC1 carries nothing that
 * identifies the origin, so the merge refuses unless the caller sets
 * `trustFramesMatchAcrossDocuments`, which takes the frames on trust and checks nothing.
 */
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

  const kept = sources.map((s) => s.meshes.instances.filter((i) => s.keep?.(i) ?? true));
  const positions = new Float32Array(
    kept.flat().reduce((sum, instance) => sum + instance.vertexCount, 0) * 3,
  );
  const origin = new Map<string, number>();
  const instances: SceneInstance[] = [];
  let next = 0;
  let bounds: Bounds | null = null;
  kept.forEach((list, source) => {
    const { meshes, keep } = sources[source]!;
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
    // A filtered source frames only what it draws, not the context it dropped.
    const own = keep ? boundsOfInstances(meshes, keep) : list.length ? meshes.bounds : null;
    if (own) bounds = bounds ? union(bounds, own) : own;
  });
  return {
    ok: true,
    // ponytail: stub-clip `cuts` are not carried; decoded artifacts have none. Merge them by
    // source when a clipped read is ever merged.
    meshes: new SceneMeshes(positions, bounds ?? first.meshes.bounds, instances),
    sourceOf: (instance) => origin.get(instance.key),
    dropped: sources.map((s, i) => s.meshes.instances.length - kept[i]!.length),
    frames: sameDocument ? "same-document" : "trusted",
  };
}

/** A change picture's sources, in merge order: the new version owns the keys and the context. */
export const CHANGE = { after: 0, before: 1 } as const;
/** The old version contributes only what was asked for; its context is the new version's. */
export const beforeKeep = (instance: SceneInstance) => instance.focus;
/** New version solid (subject), old version a ghost (the stub tier: translucent, mixed toward the
 * ground, kept through context presets), everything else context. Tiers only, no hue. */
export const changePaint =
  (sourceOf: MergedScene["sourceOf"]): PaintOf =>
  (instance) =>
    sourceOf(instance) === CHANGE.before
      ? { tier: "stub", neighbour: true }
      : { tier: instance.focus ? "subject" : "context" };
