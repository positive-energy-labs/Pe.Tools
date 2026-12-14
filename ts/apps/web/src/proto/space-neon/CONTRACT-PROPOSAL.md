# Spatial 3D Lab, Corridor Routing & Picture Substrate — Contract Proposal

**Authoring round:** Cleanroom `protoui` exploration (`/proto-space-neon?variant=a|b|c|d`) on `587158046` (ADR 0074).

This proposal specifies the cleanest Host, Sidecar, Telemetry, Picture Recipe, and View Template contracts demanded by the four prototype variants — treating existing endpoints as inputs rather than sacred constraints.

---

## 1. `Pe.Host` Surface Over `SpaceEngineSidecar` (< 10 ms Steering Round-Trip)

Today `ts/apps/host/src/local/space-engine.ts` already owns the Effect-scoped `SpaceEngineSidecar` service, but web routes still only see `revit.detail.space-route` / `revit.detail.space-scene` through the general Revit operation bridge. Interactive 3D waypoint dragging (Variant A & D) requires **sub-10 ms end-to-end round-trips with zero Revit API thread involvement**.

### Proposed Host Surface (`/pe/space-engine/*` + Effect RPC mirror)

Keep `Pe.Space.Engine` strictly private on `127.0.0.1:<ephemeral>` (loopback, no browser CORS) and expose a thin authenticated host facade in `ts/apps/host/src/local/` (with Worker-safe schema contracts in `@pe/host-contracts/space`):

| Endpoint / RPC                            | Method | Purpose                                                                                                                                                                                    | Target Latency                           |
| ----------------------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------- |
| `/pe/space-engine/health`                 | `GET`  | Resident RAM vs `maxBytes`, loaded world keys, uptime, binary SHA                                                                                                                          | `< 2 ms`                                 |
| `/pe/space-engine/worlds/ensure`          | `POST` | Ensures `worldKey` for `(documentKey, regionHash)` is loaded from `HeavyReadCache` `.bin` (`artifactId`) or `.pseg` dir without re-calling Revit when epoch matches                        | `< 5 ms` hit / `~350 ms` cold            |
| `/pe/space-engine/worlds/:worldKey/delta` | `POST` | Pushes `DocumentClock` delta (`removedElementIds`, `upsertedElements`, `uncertain`) from `DocShadow` -> two-bounds route invalidation                                                      | `< 4 ms`                                 |
| `/pe/space-engine/route/solve`            | `POST` | Multi-option 3D corridor solve (`from`, `to`, `corridor`, `profile`, `keepOuts[]`, `maxOptions`) returning ranked options + `steerToken` + `worldRevision`                                 | `5–40 ms`                                |
| `/pe/space-engine/route/steer`            | `POST` | Live waypoint steer (`worldKey`, `steerToken`, `waypoint`, optional `keepOuts[]`). Returns `200` with exact triangle-certified legs or **`409 stale`** when delta invalidated `steerToken` | **`< 3 ms` host RTT (`0.57 ms` engine)** |
| `/pe/space-engine/query/sweep`            | `POST` | Ad-hoc polyline exact sweep verification + witness boxes                                                                                                                                   | **`< 2 ms` host RTT (`0.34 ms` engine)** |
| `/pe/space-engine/query/probe`            | `POST` | Batch vertical plenum headroom / soffit probing                                                                                                                                            | `< 3 ms`                                 |
| `/pe/space-engine/worlds/:worldKey/bvh`   | `GET`  | Bounded BVH node boxes through `maxDepth` for Variant B / D debugger                                                                                                                       | `< 3 ms`                                 |

### Key Contract Improvements Over Current Sidecar

1. **First-class `keepOuts: Aabb6[]` on `/route/solve` and `/route/steer`:** Right now `SpaceRouteRequest` (Revit C#) accepts `KeepOuts`, but `Pe.Space.Engine/HttpServer.cs` does not yet accept `keepOuts` on `/route/solve` or `/route/steer`. Adding ephemeral user keep-outs directly to the sidecar request avoids polluting `WorldStore` with fake upserted elements.
2. **Coalesced WebSocket/SSE Steer Channel (Optional Stage 2):** For 60 Hz pointer dragging, HTTP/1.1 keep-alive POST to `/pe/space-engine/route/steer` with `AbortController` supersedes in-flight frames cleanly (~1.5 ms localhost RTT). Only promote to a dedicated `/pe/space-engine/stream` binary WS if multi-waypoint simultaneous dragging exceeds 16 ms.
3. **Explicit `409 stale` Payload:** Include `{ error: "stale", currentRevision, tokenRevision, invalidatedByBoundsCount, dirtyElementIds[] }` so the UI can highlight _which_ moved structural member invalidated the steering field (Variant A's stale banner) rather than showing an opaque retry button.
4. **Fail-Closed `DuctPlacer.Commit()` Handoff:** Steering stays 100% out-of-proc; only clicking **Commit Preflight** dispatches a single typed Revit command carrying `{ worldRevision, sceneSha256, polyline, profile, allowUncertified }`. Revit re-verifies `DocumentClock.Seq === worldRevision` before opening a transaction.

---

## 2. Telemetry & Receipts for Mechanical Regression Catching (Variant B)

Silent spatial regressions (coordinate-frame drift, voxel-vs-triangle leaks, link coverage lies, RAM bloat) must be caught mechanically by structured receipts emitted on every spatial boundary:

### A. `HeavyReadCache` Receipt (`spaceScene` & `spaceRoute`)

```ts
export interface SpatialCacheReceipt {
  readonly cacheKind: "heavy-read-cache" | "pseg-warm" | "revit-cold" | "stage4-indexed";
  readonly documentKey: string;
  readonly documentClockSeq: number;
  readonly artifactSha256: string; // Bit-exactness invariant across cold/stage4/warm
  readonly singleflightCoalesced: boolean;
  readonly revitCalls: number; // Must be 0 on HRC hit and Sidecar queries
  readonly contextGeomCalls: number;
  readonly rawGeomCalls: number;
  readonly nativeMs: number;
  readonly ramDeltaMiB: number;
}
```

### B. `Pe.Space.Engine` Query & World Receipt

```ts
export interface EngineCoverageStamp {
  readonly worldRevision: number;
  readonly bvhHash: string; // Deterministic hash over ElementTree + triangle count
  readonly elementCount: number;
  readonly triangleCount: number;
  readonly residentBytes: number;
  readonly maxBytes: number; // 768 MiB LRU cap assertion
  readonly coverageComplete: boolean;
  readonly unloadedLinksInRegion: readonly {
    readonly linkName: string;
    readonly discipline: string;
    readonly overlapsCorridor: boolean;
  }[];
  readonly refinementWitnesses: readonly {
    readonly round: number;
    readonly voxelVerdict: "FREE" | "OCCUPIED";
    readonly exactVerdict: "HIT" | "NEAR";
    readonly gapFt: number;
    readonly elementId: number | string;
    readonly witnessBox: readonly [number, number, number, number, number, number];
  }[];
}
```

### C. `Scene3D` Web Renderer Frame Receipt

Expose a lightweight read-only diagnostic hook (`window.__PE_SCENE_STATS__` / Effect Atom) reporting:

- `rendererKind: "webgl2" | "canvas2d-fallback"`
- `uploadedTriangles`, `drawCalls`, `gpuBufferBytes`
- `frameConvention` (`"revit-internal-feet-z-up"`) + `frameIdentityHash`
- `droppedContextCount` (cropped outside section box)
- `lastFrameMs` (catches accidental full-scene rebuilds on hover or waypoint steer)

**Mechanical Ratchets Enabled:**

1. `sha256(warm) === sha256(cold)` verified in CI & Variant B runner.
2. `unloadedLinksInRegion.some(l => l.overlapsCorridor) => verdict !== "CLEAR"` enforced by schema decoder (ADR 0042).
3. `residentBytes <= maxBytes` + `p95(steerMs) < 1.0 ms` checked against regression ceilings.

---

## 3. Pea Picture Recipes & View Templates Architecture (Variants C & D)

### Pea Picture Recipes: Stateless Typed URLs First, Optional Pinned Evidence Cards

**Recommendation:** Keep **stateless typed URLs** as the canonical addressing primitive (extending `/change-picture` and Surface Philosophy N5), backed by immutable content-addressed `.psc1` artifacts — and store **Evidence Cards** only as tiny JSON manifests (~1–2 KB) referencing those immutable SHAs inside Work/Thread history:

```ts
export interface PeaPictureRecipe {
  readonly version: 2;
  readonly afterSha256: string;
  readonly beforeSha256?: string;
  readonly trustFrames?: boolean; // Explicit opt-in for cross-document comparisons
  readonly preset: "all" | "walls" | "structural" | "no-lighting" | "nearby-structure" | "subject";
  readonly clipBoxFt?: readonly [number, number, number, number, number, number];
  readonly camera: {
    readonly azimuth: number;
    readonly elevation: number;
    readonly distance: number;
    readonly targetFt: readonly [number, number, number];
  };
  readonly routeOverlay?: {
    readonly polyline: ReadonlyArray<readonly [number, number, number]>;
    readonly widthFt: number;
    readonly heightFt: number;
    readonly clearanceFt: number;
  };
  readonly footnotes: readonly {
    readonly index: number;
    readonly subjectName: string;
    readonly revitId: number;
    readonly positionFt: readonly [number, number, number];
    readonly tag: string;
    readonly tone: "neutral" | "caution" | "alarm" | "pea";
  }[];
}
```

Why this split wins:

- **Zero stale screenshots:** Opening a recipe URL always re-renders cleanly from immutable `.psc1` geometry + deterministic camera/clip math, while exporting a PNG bakes the footnotes and provenance stamp into the image for external sharing.
- **Dual-Sight Parity ("What Pea Sees" vs "What Human Sees"):** One `PeaPictureRecipe` produces both the rich Three.js view for humans and the bounded `SpatialEvidenceSummary` JSON (~18–25 KB) for Pea — guaranteeing Pea and the engineer argue over the exact same clipped region, witnesses, and unloaded-link truth.

### Do 3D View Templates Belong Here or as a Separate Revit Write Contract?

**Recommendation: Split the _preview_ from the _Revit write contract_.**

1. **Live Visual Preview belongs in the Spatial surface (Variant D):** Category visibility, section box, cut plane Z, and phase overrides render at 60 FPS purely in `Scene3D` using metadata already present in `.psc1` / `RowsAnswer` — zero Revit calls, instant visual feedback replacing Revit's nested modal Visibility/Graphics dialogs.
2. **Persisting changes back to Revit belongs in a separate typed Revit Write Contract (`revit.write.view-template-patch`):** Revit `View` / `ViewTemplate` mutations carry document-wide blast radius (linked view assignments, filter rules, workset visibility, discipline locks) and must go through Pe.Tools' standard shared **Work** staging + preflight + armed **Apply** button (`P2` in Surface Philosophy), never silent side effects from a 3D eye toggle.
3. **Recommended Product Shape:** Graduate **Variant A (Corridor Routing & Steering Sandbox)** as the flagship interactive spatial workbench, absorb **Variant D's live visibility/cut-plane strip + revision delta scrubber** as collapsible lenses on the same spatial canvas, keep **Variant C's Picture Recipe & Ghost Diff** as the one-click "Capture / Compare Evidence" mode, and keep **Variant B's 5-stage Proving Lab** behind a dev/diagnostics mode (`?mode=prove` or `/space-lab`) so daily MEP engineers get a calm drafting instrument while developers retain full-chain benchmark and BVH regression tooling.
