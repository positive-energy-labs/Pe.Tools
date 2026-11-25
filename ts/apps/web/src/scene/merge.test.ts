import { expect, it } from "vite-plus/test";
import {
  beforeKeep,
  CHANGE,
  changePaint,
  focusBox,
  focusReach,
  mergeScenes,
  nearFocus,
  obstaclesOf,
} from "@pe/web-kernel/scene/merge";
import { SceneMeshes, type SceneInstance } from "@pe/web-kernel/scene/types";

const FRAME = "host-internal-ft";
const instance = (key: string, focus: boolean, firstVertex: number): SceneInstance => ({
  key,
  revitId: 1,
  uniqueId: key,
  documentKey: "doc",
  linkInstanceId: null,
  category: "Test elements",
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

it("crops context by the focus's own reach and counts what it removed", () => {
  // Focus: a 2 x 1 x 1 box at the origin, so the reach is 1. Context at a gap of 0.5, 1 and 1.5.
  const box = (x: number) => [x, 0, 0, x + 1, 1, 0, x, 0, 1];
  const meshes = new SceneMeshes(
    new Float32Array([0, 0, 0, 2, 1, 0, 0, 0, 1, ...box(2.5), ...box(3), ...box(3.5)]),
    { minX: 0, minY: 0, minZ: 0, maxX: 4.5, maxY: 1, maxZ: 1 },
    ["duct", "half", "one", "far"].map((key, n) => instance(key, n === 0, n * 3)),
  );
  const focus = focusBox([meshes])!;
  expect(focusReach(focus)).toBe(1);
  const frame = { frame: FRAME, documentKey: "doc" };
  const merged = mergeScenes([{ meshes, frame, keep: nearFocus(meshes, focus) }]);
  if (!merged.ok) throw Error(merged.refusal);
  expect(merged.meshes.instances.map((i) => i.key)).toEqual(["duct", "half", "one"]);
  expect(merged.dropped).toEqual([1]);
  expect(merged.meshes.bounds.maxX).toBe(4);
});

it("picks as obstacles the linked context the change cleared, by box", () => {
  // Old duct box 0..1, new 1.5..2.5 on x. Linked steel meets only the old, a host fitting the old,
  // a linked wall both (a penetration the new duct still makes), linked steel neither.
  const linked = (key: string, first: number) => ({
    ...instance(key, false, first),
    linkInstanceId: 7,
  });
  const meshes = new SceneMeshes(
    new Float32Array([
      ...[0.5, 0, 0, 1.2, 0, 0, 0.5, 1, 0],
      ...[0.5, 0, 0, 1.2, 0, 0, 0.5, 1, 0],
      ...[0.5, 0, 0, 2, 0, 0, 0.5, 1, 0],
      ...[3, 0, 0, 4, 0, 0, 3, 1, 0],
    ]),
    { minX: 0.5, minY: 0, minZ: 0, maxX: 4, maxY: 1, maxZ: 0 },
    [linked("steel", 0), instance("fitting", false, 3), linked("wall", 6), linked("clear", 9)],
  );
  const box = (minX: number, maxX: number) => ({ minX, minY: 0, minZ: 0, maxX, maxY: 1, maxZ: 0 });
  const hit = obstaclesOf(meshes, box(0, 1), box(1.5, 2.5));
  expect([...hit]).toEqual(["steel"]);
  const paint = changePaint(() => CHANGE.after, hit);
  expect(meshes.instances.map((i) => paint(i)?.tier)).toEqual([
    "obstacle",
    "context",
    "context",
    "context",
  ]);
});
