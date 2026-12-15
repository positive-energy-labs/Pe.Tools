# Space, Change & Time map

Start from `826eff15d` on `crusade/space-change-time-20261215`. Treat `crusade/spatial-3d-cache-20261213` at `587158046` as experimental evidence. Keep it intact. Rebuild against current owners on main. No wholesale merge.

**Outcome.** Pea can explore a route, notice when an edit affects it, revisit the evidence after a sync, and check it before authoring. A schedule uses the same change evidence. Prioritize Space, then generalized reuse close behind, then Placement. History capture starts with the first change reader. Keep the UI, general host rewrite and release work out of this run.

## Nouns and invariants

- A **question** names its inputs, model, placements, view or filter where relevant, units, coordinate frame and rules. Its **observation** names when, where and how completely it was answered. Empty space is a result. A new pipe can invalidate it without touching any previous hit.
- An **edit** belongs to one open document and an ordered sequence. Remember additions, changes, deletions, undo, redo and gaps as available. A **sync** is an occurrence even if its content repeats or capture fails. **Content** can be deduplicated. Establish shared ancestry only from evidence. Preserve Save As, detach, reopen, renumbering and concurrent-local distinctions under ADR 0060.
- **History** retains bounded evidence under an explicit retention policy. **Cache** contents are disposable. Removing cache entries must preserve promised history. A digest of IDs, version stamps and bounds cannot replay geometry. Retain selected exact inputs with their coverage for replay. Describe missing, partial, expired and unobserved states honestly.
- Best effort for recording. Conservative reuse for reads. A frozen preview remains inspectable. A write needs live validation inside Revit at the point of mutation. Never equate freshness, completeness and absence of hits.
- Preserve public script and Pod capabilities, eight spatial operations, viewer export including overview and focus modes, room inference and measurement, exact slices and original CAD curves. Account for legacy whole-model reads, cancellation and resource budgets. Recover existing Placement intent, draft editing, keep, cleanup, reporting and connection semantics. Seek an owner ruling before retiring relied-on or emerging behavior.

### Ownership contracts

| Question | Geometry | Change and reuse | History and Placement |
|---|---|---|---|
| Who owns the fact? | Revit captures. One portable library computes queries and clearance. | The document tracker orders native observations. Query owners declare scope. One rule decides whether evidence is sufficient for reuse. | Project owns verified workshared versions. Host owns receipts and local observations. T3 owns runs. Revit owns actual construction. |
| Which identity? | Source, stable element, placement transform, representation and exact reach. Rebind numeric IDs live. | SDK document key, internal opening, sequence and question dependencies including potential new members. | Distinct occurrence, content hash and proven parent links. Join by ID, never by time. |
| When is it trustworthy? | Publish complete checked bytes atomically. Incomplete sources stay visible. | Reject stale in-flight publication. Unknown previous bounds, indirect dependencies or lost continuity widen invalidation. | Record capture outcome independently. Attach receipt references when witnessed. Validate the current draft before conversion and inspect the result. |
| What crosses the boundary? | Revit-free values. C# DTOs and generated operations. Viewer output may omit triangles. | Bounded evidence across the existing SDK and host. No Revit objects off-thread. | A derived Timeline read, with private edits separate from project-visible changes. Historical reads have no write authority. |
| What disappears? | Duplicate math, competing acquisition and mutable pack ownership after parity. | Independent cache change listeners and timestamp guesses for migrated reads. Keep host ordering distinct from native observation order. | No duplicate T3 records, cache-derived ancestry, or independent Placement obstacle walk. |

## Ordered deletable slices

Estimates are uncalibrated hours and absolute net production-line change, with direction. Reprice after measuring obligations and the first wave. Prefer subtraction when it earns its cost. Share contracts before parallel writers. Verify disjoint files against the frozen tip. The matching proof IDs and observed paths live in the run's `ROWS.md`.

Wave: 0 sct/obligations
Wave-Status: 0 ACTIVE
Estimate: sct/obligations 1.5h 120L 0

- **sct/obligations** · Freeze before/after questions, map each relied-on, emerging and experimental capability to owner, disposition and proof. Check current baseline including guards and dependent packages. Reproduce the connector-lead counterexample on the experiment. Inventory change listeners and hidden script callers. Pin fixtures before deletion. Falsifier T0/J1/J2 — differing acquisition scope or dropped Room, CAD, Pod or viewer behavior invalidates comparison. Observe `dotnet/Pe.Revit.Tests`, `tools/space-proof`, `ts/products/ducts/contract`.

Wave: 1 sct/geometry sct/observations
Estimate: sct/geometry 3h 450L -
Estimate: sct/observations 2h 350L +

- **sct/geometry** · Extract one portable kernel for spatial indexing, exact Sweep, Slice, Probe, transforms and containment. Keep Revit acquisition in `dotnet/Pe.Revit.Space`. Preserve evidence for incomplete and non-manifold inputs and compact Pea answers without losing detail. T1/J2 — containment, sparse reach, vertical probes, mirrored winding, loaded links and raw room boundaries must survive. Observe `dotnet/Pe.Space`, `dotnet/Pe.Shared.RevitData/Space`, Partition and Takeoff.
- **sct/observations** · Consolidate document changes for Space, DocShadow and sync capture. Begin a bounded private sequence with gaps and receipt links where available. Flush plain data off-thread. Preserve save, close, rekey and rollback behavior. T2/J3 — empty rollback, late result, delete and reopen must invalidate old evidence. Observe `dotnet/Pe.Revit`, `dotnet/Pe.App/AppCore.cs`, `dotnet/Pe.Revit.Global/Services/Host`. Settle Space wiring on a shared base with geometry.

Wave: 2 sct/acquisition sct/reuse
Estimate: sct/acquisition 3h 750L +
Estimate: sct/reuse 2h 300L +

- **sct/acquisition** · One acquisition path with bounded immutable records and a cheap warm index. Preserve live IDs, links, level-dependent CAD, worksets, options, cropped multi-solid DirectShapes, transforms and concurrent publication. Separate exact query geometry from display projection. T1/T3/J1 — identical matched answers, fewer native calls, no stale warm hits or permanent full-cache failure. Observe `dotnet/Pe.Revit.Space` and `SpaceSceneOps.cs`.
- **sct/reuse** · Apply the same reuse rule to a corridor and a real schedule. Use existing host fact ordering, read dependencies and heavy cache. Start with broad eviction. Track old and new bounds or narrower categories only where measured. Compare decisions against forced fresh results before trusting selective reuse. T2/J3 — new membership, indirect edits, disconnect and late completion cannot serve stale current data. Observe `ts/packages/host-core/src/{reads,cache,fleet}`, `ts/apps/host/src/{document-marks,heavy-read-stores,schedule-actions}.ts` and schedule readers. Leave unrelated write journal changes out.

Wave: 3 sct/history sct/routing
Estimate: sct/history 3h 650L +
Estimate: sct/routing 3h 900L +

- **sct/history** · Deliver a narrow read from two observed workshared syncs through physical element comparison and one retained corridor replay after cache eviction. Record failed captures and identical syncs. Preserve observed edit then undo locally. Exercise two locals and distinguish actor from synchronizer. Keep a bounded retention policy and measure bytes and sync latency. T4/J4 — state loss, invented ancestry, misattribution or a false zero diff fails. Observe `ElementVersionDigestCollector.cs`, `ElementVersionDigestContracts.cs`, `SyncDigestStore.cs`, `ElementDigestOps.cs`, host facts, receipts and history reads. Record any revision to ADR 0061 in a successor ADR.
- **sct/routing** · Reuse the kernel for diverse 3D candidates and interactive steering. Verify the final continuous route including leads, bends, clearances and keep-outs. Separate advisory paths from certified answers. Time matched loaded queries and end-to-end steering separately. T5/J5 — a keep-out crossing the first foot, a newly obstructed path or missing coverage cannot yield current CLEAR. Observe portable routing and `SpaceOps.cs`. Try a bounded resident helper only if measurements justify its lifecycle. No duplicate engine or installer work.

Wave: 4 sct/placement
Estimate: sct/placement 2.5h 400L -

- **sct/placement** · Remove duplicate acquisition and routing where the replacement carries the behavior. Preserve typed scripts, manual steering, connection exemptions and human control. Validate live placeholders and current coverage inside the Revit operation before conversion. Report constructed ducts, fittings, insulation and connection failures. T5/J6 — a hand drag or late obstruction must defeat an obsolete clean result. Observe `dotnet/Pe.Revit.Placement`, Space and the Ducts scripting guide.

## Deletion criteria

- Every retained capability has one home and a real witness. Record approved losses. Compare outputs at matching scope, units, link availability and model state. Count moved code once. No permanent dual readers, speculative cache language or private wire copies.
- Prefer reacquisition over intricate tracking. Measure a win before narrowing invalidation. Stop optimizing when marginal savings cost disproportionate machinery. Gaps are acceptable in private history. Stale authoritative answers and silent losses are defects.
- Bound this effort to the rows above. Defer exhaustive reconstruction, arbitrary branching and merging, full Work replay, activity collection, Timeline UI, renderer overhaul, broad journal changes, automatic pre-indexing and deployment. Preserve a route to arbitrary historical inspection through self-describing captures.
- Use the campaign's one end gate. Close on a verified candidate with explicit unresolved items, proof limits and two-way capability accounting. Promote durable decisions, remove this map after the final pulse, and leave the experimental branch intact.

## Risk tier per surface

| Risk | Scope | Evidence |
|---|---|---|
| High | Public operations, identity, retained version data, document mutation | Independent non-author review and relevant native or crash/recovery journey. Hold the affected operation on integrity concerns. |
| Medium | Portable geometry, cache, history reads, adapters | Real geometry fixtures, real SQLite and measured cold, warm and invalidated reads. |
| Protected consumers | Rooms, Takeoff, viewer, Families, schedules and scripts | Check behavior through existing consumers. Keep changes to necessary integration. |

## Decision log

- 2026-12-15 · Owner prioritizes Space, generalized change-aware caching close behind, then Placement. Historical reconstruction is a long-term objective. Preserve useful intermediate evidence with bounded effort.
- 2026-12-15 · Design proposal for verification against [ADR 0061](../../adr/0061-each-fact-has-one-owner-the-timeline-is-a-view.md) — distinguish the occurrence of sync from its digest and shared ancestry. Keep [ADR 0072](../../adr/0072-portable-effect-host-core.md) separation of rebuildable cache and retained history.
- 2026-12-15 · Reference evidence only. The experimental warm scene preserved triangle bytes while cutting acquisition time. All 51 segments in six saved live route options were UNKNOWN. A deterministic lead through a keep-out returned CLEAR while the same solid returned HIT. Reproduce these on matched inputs before claiming improvement.
