import * as THREE from "three";
import { describe, expect, it, vi } from "vite-plus/test";
import type { Psc1Metadata } from "./psc1";
import type { PreparedGeometry } from "./prepare-geometry";
import { SceneResourceCache } from "./scene-cache";

function makeScene(
  opts: {
    doc?: string;
    revision?: string;
    complete?: boolean;
    optional?: boolean;
    floats?: number;
  } = {},
) {
  const metadata = {
    evidence: {
      documentKey: opts.doc ?? "doc-1",
      revision: opts.revision ?? "r1",
      sources: [],
    },
    completeness: { complete: opts.complete ?? true },
    elements: [{ focus: !(opts.optional ?? false) }],
  } as unknown as Psc1Metadata;
  return { metadata, positions: new Float32Array(opts.floats ?? 12) };
}

function makePrepared(floats = 12): PreparedGeometry {
  return {
    positions: new Float32Array(floats),
    normals: new Float32Array(floats),
    continuation: new Float32Array(floats / 3),
    field: { data: new Uint8Array(8), dims: [2, 2, 2], min: [0, 0, 0], cellFt: 1 },
    edges: [null],
    boxes: [[0, 0, 0, 1, 1, 1]],
    spheres: [[0, 0, 0, 1]],
    angles: [null],
  };
}

describe("SceneResourceCache", () => {
  it("evicts optional decoded scenes before focus scenes and invokes onEvict", () => {
    const cache = new SceneResourceCache({ maxDecodedScenes: 2 });
    const evicted: string[] = [];
    cache.putDecoded("focus-1", makeScene({ optional: false }), () => evicted.push("focus-1"));
    cache.putDecoded("opt-1", makeScene({ optional: true }), () => evicted.push("opt-1"));
    cache.putDecoded("focus-2", makeScene({ optional: false }), () => evicted.push("focus-2"));

    expect(evicted).toEqual(["opt-1"]);
    expect(cache.getDecoded("opt-1")).toBeUndefined();
    expect(cache.getDecoded("focus-1")).toBeDefined();
    expect(cache.getDecoded("focus-2")).toBeDefined();
  });

  it("invalidates stale document revisions and skips incomplete captures", () => {
    const cache = new SceneResourceCache();
    const onEvict = vi.fn();
    cache.putDecoded("a", makeScene({ doc: "d1", revision: "r1" }), onEvict);
    cache.putDecoded("b", makeScene({ doc: "d1", revision: "r2" }));
    expect(onEvict).toHaveBeenCalledTimes(1);
    expect(cache.getDecoded("a")).toBeUndefined();
    expect(cache.getDecoded("b")).toBeDefined();

    cache.putDecoded("partial", makeScene({ doc: "d2", complete: false }));
    expect(cache.getDecoded("partial")).toBeUndefined();
  });

  it("rejects decoded scenes exceeding maxDecodedBytes", () => {
    const cache = new SceneResourceCache({ maxDecodedBytes: 64 });
    expect(() => cache.putDecoded("huge", makeScene({ floats: 100 }))).toThrow(
      /resident geometry budget/,
    );
  });

  it("enforces prepared LRU budget and tracks GPU object disposal", () => {
    const cache = new SceneResourceCache({ maxPreparedBytes: 1024 });
    const evicted: string[] = [];
    cache.putPrepared("p1", makePrepared(30), true, () => evicted.push("p1"));
    cache.putPrepared("p2", makePrepared(30), false, () => evicted.push("p2"));
    cache.putPrepared("p3", makePrepared(30), false, () => evicted.push("p3"));
    expect(evicted).toContain("p1");
    expect(cache.getPrepared("p1")).toBeUndefined();

    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.BufferAttribute(new Float32Array(9), 3));
    const mesh = new THREE.Mesh(geo);
    cache.ownGpu(mesh);
    expect(cache.snapshot().gpuEstimateBytes).toBe(36);
    geo.dispose();
    expect(cache.snapshot().gpuEstimateBytes).toBe(0);
  });
});
