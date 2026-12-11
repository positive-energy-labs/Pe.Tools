import { describe, expect, it } from "vite-plus/test";
import type { Psc1Metadata } from "./psc1";
import type { PreparedGeometry } from "./prepare-geometry";
import { SceneResourceCache } from "./scene-cache";

type EvidenceSource = Psc1Metadata["evidence"]["sources"][number];

function makeSource(version = "lr1"): EvidenceSource {
  return {
    placement: { hostDocumentKey: "doc-1", linkUniqueId: "link-1" },
    documentKey: "linked-1",
    revision: { kind: "document-version", version },
    availability: "loaded",
    toHost: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0],
  } as unknown as EvidenceSource;
}

function makeScene(
  opts: {
    doc?: string;
    revision?: string;
    complete?: boolean;
    optional?: boolean;
    floats?: number;
    sources?: EvidenceSource[];
  } = {},
) {
  const metadata = {
    evidence: {
      documentKey: opts.doc ?? "doc-1",
      revision: opts.revision ?? "r1",
      sources: opts.sources ?? [],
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
  it("evicts optional decoded scenes before focus scenes", () => {
    const cache = new SceneResourceCache({ maxDecodedScenes: 2 });
    cache.putDecoded("focus-1", makeScene({ doc: "d1", optional: false }));
    cache.putDecoded("opt-1", makeScene({ doc: "d2", optional: true }));
    cache.putDecoded("focus-2", makeScene({ doc: "d3", optional: false }));

    expect(cache.getDecoded("opt-1")).toBeUndefined();
    expect(cache.getDecoded("focus-1")).toBeDefined();
    expect(cache.getDecoded("focus-2")).toBeDefined();
  });

  it("updates decoded LRU recency on getDecoded before evicting on overflow", () => {
    const cache = new SceneResourceCache({ maxDecodedScenes: 2 });
    cache.putDecoded("a", makeScene({ doc: "doc-a", optional: false }));
    cache.putDecoded("b", makeScene({ doc: "doc-b", optional: false }));

    // Touch A so B becomes least-recently-used.
    expect(cache.getDecoded("a")).toBeDefined();

    cache.putDecoded("c", makeScene({ doc: "doc-c", optional: false }));

    expect(cache.getDecoded("b")).toBeUndefined();
    expect(cache.getDecoded("a")).toBeDefined();
    expect(cache.getDecoded("c")).toBeDefined();
  });

  it("evicts prepared entries when decoded usage shrinks prepared headroom", () => {
    const cache = new SceneResourceCache({ maxDecodedBytes: 4096, maxPreparedBytes: 4096 });
    cache.putPrepared("p1", makePrepared(30), false);
    expect(cache.getPrepared("p1")).toBeDefined();
    expect(cache.snapshot().preparedEntries).toBe(1);

    // Admit a decoded scene that consumes most of maxDecodedBytes, reducing preparedLimitBytes
    // below p1's footprint even though p1 fits inside maxPreparedBytes on its own.
    cache.putDecoded("d1", makeScene({ doc: "doc-big", floats: 170 }));

    const snap = cache.snapshot();
    expect(snap.decodedScenes).toBe(1);
    expect(snap.preparedLimitBytes).toBeLessThan(cache.maxPreparedBytes);
    expect(snap.preparedEntries).toBe(0);
    expect(cache.getPrepared("p1")).toBeUndefined();
  });

  it("invalidates cached scenes for the same document and revision when evidence sources change", () => {
    const cache = new SceneResourceCache();
    cache.putDecoded("a", makeScene({ doc: "d1", revision: "r1", sources: [makeSource("lr1")] }));
    cache.putDecoded("b", makeScene({ doc: "d1", revision: "r1", sources: [makeSource("lr1")] }));

    expect(cache.getDecoded("a")).toBeDefined();
    expect(cache.getDecoded("b")).toBeDefined();

    // Same documentKey and revision, but linked source revision changed -> invalidates prior entries.
    cache.putDecoded("c", makeScene({ doc: "d1", revision: "r1", sources: [makeSource("lr2")] }));

    expect(cache.getDecoded("a")).toBeUndefined();
    expect(cache.getDecoded("b")).toBeUndefined();
    expect(cache.getDecoded("c")).toBeDefined();
  });

  it("invalidates stale document revisions and skips incomplete captures", () => {
    const cache = new SceneResourceCache();
    cache.putDecoded("a", makeScene({ doc: "d1", revision: "r1" }));
    cache.putDecoded("b", makeScene({ doc: "d1", revision: "r2" }));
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

  it("enforces prepared LRU budget and updates recency on getPrepared", () => {
    const cache = new SceneResourceCache({ maxPreparedBytes: 1024 });
    cache.putPrepared("p1", makePrepared(30), true);
    cache.putPrepared("p2", makePrepared(30), false);
    cache.putPrepared("p3", makePrepared(30), false);
    expect(cache.getPrepared("p1")).toBeUndefined();
    expect(cache.getPrepared("p2")).toBeDefined();

    // Touch p2 above so p3 is now LRU among non-optional entries; adding p4 evicts p3.
    cache.putPrepared("p4", makePrepared(30), false);
    expect(cache.getPrepared("p3")).toBeUndefined();
    expect(cache.getPrepared("p2")).toBeDefined();
    expect(cache.getPrepared("p4")).toBeDefined();
  });
});
