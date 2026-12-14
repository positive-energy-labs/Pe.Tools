# 0074: Out-of-proc resident spatial engine, 3D multi-option corridor routing, and throwaway headless IFC pre-indexing

Status: accepted · Date: 2026-12-14
Builds on: [ADR 0025](0025-accurate-geometry-first.md), [ADR 0042](0042-evidence-and-honest-unknowns.md), [ADR 0068](0068-post-foundation-refinements.md), [ADR 0072](0072-portable-effect-host-core.md), and [ADR 0073](0073-spatial-immutable-segments-unified-clocks-and-pea-sight.md).
Supersedes: 2026-10-26 no-resident-geometry ruling in `docs/features/spatial/LEDGER.md` (specifically for out-of-process managed geometry; in-Revit host pack lifecycle rules under ADR 0060 remain unchanged).

## Context

[ADR 0073](0073-spatial-immutable-segments-unified-clocks-and-pea-sight.md) replaced mutable `GPK1` packs with immutable `.pseg` segments and `.pman` warm manifests, cutting repeat native geometry calls by 87.8–99.7%. However, three structural walls prevented near-instant collaborative 3D duct routing with Pea on heavy real-world MEP models (benchmarked on Chadds East Garage Mechanical Room with an 85k-element IFC link loaded):

1. **Every spatial query still ran on Revit's single UI/API thread and rebuilt BVH structures from scratch:** Even after Stage 1 cut warm in-Revit scene reads from `1,368.0 ms → 645.9 ms` (`1,514 → 4` context geometry calls), every interactive sweep or waypoint drag paid ~650 ms – 2.7 s of Revit API thread round-trip overhead.
2. **No 3D multi-option corridor router or interactive steering substrate:** `Pe.Revit.Placement` searched a fixed-elevation 2D grid returning a single path and previously did not enforce live post-drag placeholder or constructed-element scans before/after `Commit()`. Pea lacked a single semantic operation to propose multiple geometrically distinct 3D routes and steer them interactively.
3. **First-time cold IFC meshing permanently bloats interactive Revit RAM:** Even with zero resident managed geometry inside Revit, Revit's own native C++ geometry cache retains +500 MiB to +5 GiB per heavy IFC link until the Revit process exits.

## Decision

Following three explicit owner rulings on 2026-12-14, Pe.Tools adopts a four-stage spatial architecture on top of ADR 0073:

### 1. Stage 0–1: Placement safety closure and in-Revit read floor (`Pe.Revit.Placement`, `Pe.Revit.Space`)
- **`Pe.Revit.Placement` fail-closed `Commit()`:** `DuctPlacer.Solve()` reuses `Engine.Solve`'s `ObstacleIndex` (no double `SpaceWorld.Prepare`); `DuctPlacer.Commit(bool allowUncertified = false)` scans live placeholders pre-commit, refuses `UnknownPaths > 0` before conversion unless explicitly opted in, records structured `ConnectionFailures`, and runs `Report.ScanLiveElements` on constructed ducts/fittings/insulation post-commit.
- **In-Revit hot-path reductions:** Cache `Levels.Read` by `(DocumentKey, DocumentClock.Seq, linkOpenIds)`; reuse `.pseg`/`.pman` and clip in managed memory for boundary-straddling link elements (`<= 200 ft`) and non-`DirectShape` host elements (preserving host multi-body `DirectShape` cropping); use `stackalloc` zero-heap BVH traversal in `SweepCore` Pass 1 and `ProbeBatchCore` Pass 2; throttle `.pseg` NTFS `Touch()` to 1 hour.

### 2. Stage 2: 3D multi-option free-space router, cost-to-goal steering field, and `revit.detail.space-route` (`Pe.Revit.Space`, `Pe.Revit.Global`)
- **`FreeSpaceGrid` + `CostToGoalField` + `CorridorRouter` (`dotnet/Pe.Revit.Space/Routing/`):** Pure managed C# (`net48` + `net8.0`, zero `Autodesk.Revit.DB` types). Builds a conservative 3D voxel free-space grid over the corridor, computes a multi-source `CostToGoalField` for exact heuristic guidance and microsecond interactive waypoint steering (`SteerThrough`), and searches up to 6 diverse 3D route variants (`balanced`, `alternate`, `high`, `low`, `high-alternate`, `low-alternate`) supporting 90°/45° turns and vertical risers.
- **Exact triangle certification loop (ADR 0025 & ADR 0042):** Every candidate polyline is certified against exact model triangles via `Verbs.SweepCore`. Any sub-voxel `HIT` or `NEAR` witness injects its obstacle box into the grid and triggers refinement; `CLEAR` is emitted only when coverage is complete and closed-manifold containment holds, preserving honest `UNKNOWN` whenever links are unloaded or enclosures are non-manifold.
- **Public `[Op("revit.detail.space-route")]`:** Exposes multi-option and waypoint-steered 3D corridor routing as one bounded Pea operation (`SpatialEvidenceSummary` by default) projected into `@pe/host-contracts` and `@pe/product-catalog`.

### 3. Stage 3: Out-of-proc RAM-capped spatial sidecar `Pe.Space.Engine` and `Pe.Host` integration (`dotnet/Pe.Space.Engine`, `ts/apps/host`)
- **`Pe.Space.Engine` (`net8.0`, cross-platform, zero `RevitAPI.dll`):** Loopback-only (`127.0.0.1`) Kestrel HTTP+JSON daemon bound to an ephemeral port (`--port 0 --max-mb <budget>`, default 768 MiB LRU cap). Loads `.psc1` scene artifacts and Schema 8 `.pseg` segment directories directly from disk, builds per-element triangle BVHs and a top-level `ElementTree`, and serves `/health`, `/worlds/load-psc1`, `/worlds/load-pseg`, `/worlds/delta`, `DELETE /worlds/{worldKey}`, `/query/sweep`, `/query/probe`, `/route/solve`, and `/route/steer` with **zero Revit API calls**.
- **Two-bounds delta invalidation:** `/worlds/delta` invalidates cached route/steer fields intersecting **both the old and new bounds** of moved/removed/upserted elements (and drops all cached fields + sets `coverageComplete = false` on `uncertain: true`), returning `409 stale` on invalidated steer tokens.
- **`Pe.Host` scoped `SpaceEngineSidecar` + `HEAVY_READ_KINDS.spaceScene`:** `ts/apps/host/src/local/space-engine.ts` lazily spawns `Pe.Space.Engine` inside an Effect `Scope` (`Semaphore(1)` single-start, strict 64-hex `artifactId` path validation, guaranteed process kill on scope close). `ts/apps/host/src/call-route.ts` and `heavy-read-stores.ts` wire `revit.detail.space-scene` through `HeavyReadCache` (`HEAVY_READ_KINDS.spaceScene`) keyed by `(document, documentFreshnessVersion, canonicalRequest)` with on-disk `.bin` verification, coalescing concurrent reads and skipping Revit on unchanged epochs.

### 4. Stage 4: Throwaway headless Revit IFC link pre-indexer (`tools/space_index_worker.py`)
- For local/file-based heavy IFC/RVT links, an ephemeral headless Revit session under sanctioned `pe-revit session` custody performs the cold geometry pass into the shared immutable `link/` `.pseg` store and immediately exits—returning 100% of Revit's native cold heap retention to the OS before the engineer's interactive Revit session opens. ACC cloud links continue to use solver-driven demand-paged meshing inside the interactive session.

## Consequences

All numbers below were directly measured on Chadds East Garage Mechanical Room (`MEP_Chadds_Clone_Aug_11_R25_local_20261028.rvt`, Revit 2025, 85k-element IFC link `2026.07.31_3D Global in progress.ifc.rvt` **loaded**, 2,402 elements / 244,007 triangles / 11.6 MB PSC1):

| Stage / Capability | Measured Before | Measured After | Delta |
|---|---:|---:|---:|
| **Stage 1:** Warm East Garage scene read (in-Revit R25) | `1,368.0 ms` / `1,514` ctx calls / `170,498` geom calls | **`645.9 ms`** / **`4`** ctx calls / **`1,180`** geom calls | **−52.8% time, −99.7% ctx calls, −99.3% geom calls** (bit-exact SHA-256) |
| **Stage 2 (deterministic):** 244k-tri Chadds 3D corridor route + 20 waypoint steers | Single 2D fixed-Z path | **4 clash-free 3D options** (`0` HIT), **`0.061 ms`** avg steer (837k voxels) | Multi-option 3D + sub-millisecond steering |
| **Stage 2 (live Revit 2025):** `revit.detail.space-route` + steered waypoint (85k IFC link) | Manual multi-call sweep/slice loop | **4 clash-free 3D options** (`29.2–35.9 ft`, `0` HIT, `23.1 KB`, `0` inline acq) + **2 steered options** (`4.28 s` native) | Single semantic Pea op over live Revit + IFC |
| **Stage 3 (`Pe.Space.Engine`):** Real 244k-tri Chadds loopback HTTP (0 Revit calls) | `645.9 ms` in-Revit / `2,690 ms` CLI | **`0.340 ms` median / `0.770 ms` p95** sweep; **`0.570 ms` median / `0.991 ms` p95** steer (`351.7 ms` load, `23.8 MiB` RAM) | **~1,900× faster** than warm in-Revit, **<1% RAM** |
| **Stage 3 (`Pe.Host` HRC):** Repeat `revit.detail.space-scene` on unchanged R25 Chadds | Re-dispatched to Revit (`1,187 ms` native) | **`HeavyReadCache` hit** (identical `observedAt`, `0` Revit calls) | Instant repeat scene metadata + singleflight |
| **Stage 4 (live Revit 2025):** Brand-new interactive Revit cold handover after throwaway indexer | `5,829.3 ms` native / `+498.0 MiB` RAM / `278,261` geom calls | **`2,264.9 ms` native / `+129.8 MiB` RAM / `19,718` geom calls** (**27/27 = 100% IFC link hits** on first sweep) | **−61.1% native time, −73.9% RAM delta, −92.9% geom calls** |

### Residual boundaries
- **Chadds unloaded links:** 3 of 5 links in the local Chadds clone remain unloaded locally, so routes honestly report `UNKNOWN` rather than `CLEAR` (0 HIT segments against observed host + 85k IFC link geometry).
- **Linux sidecar runtime:** `Pe.Space.Engine` targets cross-platform `net8.0` with zero Windows/Revit dependencies, but live execution has only been measured on Windows so far.
- **In-Revit host pack rule preserved:** Clean host `.pseg` packs remain open-lifetime scoped per ADR 0060 (`SpaceCleanHostGeometryProofTests`), while cross-query resident worlds live out-of-proc in `Pe.Space.Engine`.
