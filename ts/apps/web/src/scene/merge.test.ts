import { expect, it } from "vite-plus/test";
import { beforeKeep, CHANGE, changePaint, mergeScenes } from "@pe/web-kernel/scene/merge";
import { SceneMeshes, type SceneInstance } from "@pe/web-kernel/scene/types";

const FRAME = "host-internal-ft";
const instance = (key: string, focus: boolean, firstVertex: number): SceneInstance => ({
  key,
  revitId: 1,
  uniqueId: key,
  documentKey: "doc",
  linkInstanceId: null,
  category: "Ducts",
  categoryId: null,
  focus,
  firstVertex,
  vertexCount: 3,
});
/** Two one-triangle instances: the duct (focus) at x = `at`, a beam (context) at x = 50. */
const scene = (at: number) =>
  new SceneMeshes(
    new Float32Array([at, 0, 0, at + 1, 0, 0, at, 1, 0, 50, 0, 0, 51, 0, 0, 50, 1, 0]),
    { minX: Math.min(at, 50), minY: 0, minZ: 0, maxX: 51, maxY: 1, maxZ: 0 },
    [instance("duct", true, 0), instance("beam", false, 3)],
  );
const source = (at: number, documentKey = "doc") => ({
  meshes: scene(at),
  frame: { frame: FRAME, documentKey },
});

it("rebases vertex ranges and keeps each mesh's source", () => {
  const merged = mergeScenes([source(10), { ...source(0), keep: beforeKeep }]);
  if (!merged.ok) throw Error(merged.refusal);
  const { meshes, sourceOf } = merged;
  expect(meshes.instances.map((i) => [i.key, i.firstVertex, sourceOf(i)])).toEqual([
    ["duct", 0, CHANGE.after],
    ["beam", 3, CHANGE.after],
    ["duct#1", 6, CHANGE.before],
  ]);
  // Every range reads its own source's vertices at its rebased offset.
  const firstX = meshes.instances.map((i) => meshes.positions[i.firstVertex * 3]);
  expect(firstX).toEqual([10, 50, 0]);
  expect(meshes.positions.length).toBe(27);
  expect(merged.dropped).toEqual([0, 1]);
  expect(merged.frames).toBe("same-document");
  // The dropped old beam does not widen the frame; the old duct does.
  expect(meshes.bounds).toEqual({ minX: 0, minY: 0, minZ: 0, maxX: 51, maxY: 1, maxZ: 0 });
  expect(meshes.instances.map((i) => changePaint(sourceOf)(i)?.tier)).toEqual([
    "subject",
    "context",
    "stub",
  ]);
});

it("refuses frames it cannot prove, by name", () => {
  expect(mergeScenes([])).toEqual({ ok: false, refusal: "no-sources" });
  const other = { ...source(0), frame: { frame: "shared-ft", documentKey: "doc" } };
  expect(mergeScenes([source(10), other])).toEqual({
    ok: false,
    refusal: "frame-convention-differs",
  });
  const sources = [source(10, "after.rvt"), source(0, "before.rvt")];
  expect(mergeScenes(sources)).toEqual({ ok: false, refusal: "frame-unproven" });
  const trusted = mergeScenes(sources, { trustFramesMatchAcrossDocuments: true });
  expect(trusted.ok && trusted.frames).toBe("trusted");
  // Trust never covers a different convention.
  expect(mergeScenes([source(10), other], { trustFramesMatchAcrossDocuments: true }).ok).toBe(
    false,
  );
});
