# spatial-3d-cache map

> Live effort map for `spatial-3d-cache-20261213` (cut cleanly from `main` @ `1893a46cb`).
> Target models: Chadds (R25, 85k IFC link on 45° wing, 309k host), Walden (R26, 281k host, 571k ARCH, 65k S26), Manuella (R25, 30% tilted families), Cleremont (R25, 4 RVT links placed 6×).
> Companion ADRs: ADR 0025, ADR 0050, ADR 0060, ADR 0067, ADR 0068, ADR 0071, ADR 0072.

## Nouns and invariants

- **Three Independent Facts:** Freshness, completeness, and immutable bytes are separate facts.
- **Four Settled 5-Line Seam Contracts:**
  1. **Geometry & Immutable Segments:** Revit owns native geometry; portable `Pe.Shared.RevitData.Space` owns Revit-free spatial math (lazy O(N log N) local-frame BVH, Sweep/Probe/Slice/Manifold) and immutable sealed segments (`FileShare.Read`, per-source cap, live numeric `ElementId` rebind, retiring mutable `GPK1` `FileShare.None`).
  2. **Unified `DocClock`, Freshness & Write Claims:** Revit `DocumentClock` (`openFence` + monotonic `seq` + bounded `DocumentChanged` delta) owns live continuity; `pe.db` owns durable write claims (including uncertain-outcome hold & real dispatch-time `consumes` recheck) and typed `(doc, ownerUid, canonicalParamKey)` claim readiness; `cache.db` owns disposable verified answers with zero new speculative tables.
  3. **Scene Artifacts, Browser Cache & "One World, Many Looks":** Content-addressed deterministic scene bytes (no timestamps in hash), `Cache-Control: immutable` (delete `cache: "no-store"`, stop host re-hashing on GET), byte-accurate GPU LRU (retaining incomplete scenes), OPFS/cached receipt persistence, Element-ID buffer driving 1-px GPU picking + screen-space silhouettes/creases + sticky non-blinking labels + ghost wire overview boxes + stable `/fans` GPU batches.
  4. **Pea Spatial Perception:** Compact `< 6,000`-char responses with `SpatialReceipt` + evidence handle (retiring inline `Acquisition[]`), multi-hit `Sweep` + closed-manifold `CLEAR`, merged 2D `Slice` footprints, `revit.context.lens` including `OST_RvtLinks`, and `Pe.Revit.Placement` unified onto `Pe.Revit.Space`.

## Ordered deletable slices

Wave: 0 step0-seams
Wave-Status: ACTIVE
Estimate: step0-seams 1.0h +350L +

Wave: 1 w1-v2-immutable-segments w1-v3-scene-wire-cache w1-v5-human-3d-feel w1-v6-docclock-claims w1-v1-space-core w1-v4-pea-sight
Wave-Status: PENDING
Estimate: w1-v2-immutable-segments 2.0h -200L -
Estimate: w1-v3-scene-wire-cache 1.5h -100L -
Estimate: w1-v5-human-3d-feel 3.0h -300L -
Estimate: w1-v6-docclock-claims 2.0h +250L +
Estimate: w1-v1-space-core 2.5h -400L -
Estimate: w1-v4-pea-sight 2.5h -150L -

Wave: 2 w2-deep-opt-and-proofs
Wave-Status: PENDING
Estimate: w2-deep-opt-and-proofs 3.0h +150L +

Wave: 3 w3-zoomout-distill
Wave-Status: PENDING
Estimate: w3-zoomout-distill 3.0h -1800L -

## Deletion criteria

- Delete mutable `GPK1` append/repair/`FileShare.None` machinery once immutable segment store passes deterministic + R25/R26 fresh rung.
- Delete `TriangleBox.cs`, dead `CoarseOpts`, dead `ClosestToSegment`, `retainSceneMeshes`, dead `useCapture` branches, `cache: "no-store"`, inline `Acquisition[]` on spatial verbs, `Pe.Revit.Placement/Obstacles.cs`, CPU `EdgesGeometry` rebuilds, and CPU linear triangle scan.
- Delete this `MAP.md` on closeout after promoting durable verdicts to `docs/features/spatial/LEDGER.md` and an ADR.

## Risk tier per surface

- **High-Stakes Triad (mandatory non-author review):** `w1-v2-immutable-segments`, `w1-v4-pea-sight`, `w1-v6-docclock-claims`.
- **Trailing purger / zoom-out review:** `w1-v1`, `w1-v3`, `w1-v5`, `w3-zoomout-distill`.

## Decision log

- 2026-12-13: Owner authorized full autonomous overnight crusade on `crusade/spatial-3d-cache-20261213` (isolated from B1 in root checkout) covering optimization, real proofs, SDK if warranted, and multi-round zoom-out code distillation.
