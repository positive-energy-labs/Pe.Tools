# Space, Change & Time map

Start from `826eff15d` on `crusade/space-change-time-20261215`. Treat `crusade/spatial-3d-cache-20261213` at `587158046` as experimental evidence. Keep it intact. Rebuild against current owners on main. No wholesale merge.

**Outcome.** Pea can explore a route, notice when an edit affects it, revisit the evidence after a sync, and check it before authoring. A schedule uses the same change evidence. Prioritize Space, then generalized reuse close behind, then Placement. History capture starts with the first change reader. Keep the UI, general host rewrite and release work out of this run.

## Nouns and invariants

- A **question** names its inputs, model, placements, view or filter where relevant, units, coordinate frame and rules. Its **observation** names when, where and how completely it was answered. Empty space is a result. A new pipe can invalidate it without touching any previous hit.
- An **edit** belongs to one open document and an ordered sequence. Remember additions, changes, deletions, undo, redo and gaps as available. A **sync** is an occurrence even if its content repeats or capture fails. **Content** can be deduplicated. Establish shared ancestry only from evidence. Preserve Save As, detach, reopen, renumbering and concurrent-local distinctions under ADR 0060.
- **History** retains bounded evidence under an explicit retention policy. **Cache** contents are disposable. Removing cache entries must preserve promised history. A digest of IDs, version stamps and bounds cannot replay geometry. Retain selected exact inputs with their coverage for replay. Describe missing, partial, expired and unobserved states honestly.
- Best effort for recording. Conservative reuse for reads. A frozen preview remains inspectable. A write needs live validation inside Revit at the point of mutation. Never equate freshness, completeness and absence of hits.
- Preserve public script and Pod capabilities, eight spatial operations, viewer export including overview and focus modes, room inference and measurement, exact slices and original CAD curves. Retain whole-model script reads, scene cancellation and budgets, and cost reporting on scoped reads. Recover existing Placement intent, draft editing, keep, cleanup, reporting and connection semantics. Seek an owner ruling before retiring relied-on or emerging behavior.

### Geometry

1. Revit captures geometry. Portable math answers spatial questions from those values.
2. Bind an observation to source, opening, placement, stable element, reach, representation and frame.
3. Publish checked bytes atomically. Preserve coverage and uncertainty independently of cache freshness.
4. Revit objects stay native. Preserve public script calls, generated operations and the scene file's consumers.
5. Remove duplicated math and the Placement walk only after behavior is witnessed. Keep distinct planning rules where the questions differ.

### Change and reuse

1. The SDK tracker identifies openings. One native sequence orders admitted edits. Host facts order host publications separately.
2. Match the exact key, session, opening, key epoch, native revision, resolved question, contributing placements and rules. Include potential new members.
3. Invalidate synchronously. Check on lookup and again before publishing or returning. A race, ambiguous target, gap or uncertain basis requires a fresh read or an explicit retry.
4. Keep native objects on the API turn. Carry bounded plain data and witnessed request IDs only. Use existing Fleet, host read and cache services.
5. Remove redundant cache subscriptions and timestamp guesses. Preserve operation monitoring, save holds, Parameter Links and sync completion status.

### History

1. Revit observes sync outcomes. The project owns verified physical versions, the host owns private observations and receipts, and T3 owns runs.
2. Distinguish an occurrence from its optional content hash and any evidenced parent. Keep the original opening and local provenance.
3. Record the outcome independently of content collection. Validate referenced bytes. Bound pending and retained storage. Represent skipped, failed, partial, expired and missing evidence explicitly.
4. Timeline joins records by witnessed IDs. Replay uses retained inputs, coverage and rules independently of cache. Historical positions have no write authority.
5. Remove reliance on timestamps, latest cache entries and Work checkpoints as proof of model state. Preserve diagnostic file comparison including nonphysical subjects.

### Placement conversion

1. The selected Revit document and current tagged placeholders own geometry. The originating solve owns branch intent.
2. Match the document, solve generation and actual draft membership. Preserve deliberate hand edits to those members. A directory name cannot establish identity.
3. Validate before mutation and inspect construction afterward. A rolled-back or superseded solve must not authorize conversion or Keep.
4. Keep scripting and draft semantics. Pass one in-memory result through automatic clean gating and conversion.
5. Remove authority from title-based lookup, mutable rereads and scans of saved paths after conversion.

## Ordered deletable slices

Estimates are uncalibrated hours and absolute net production-line change, with direction. Reprice after measuring obligations and the first wave. Prefer subtraction when it earns its cost. Share contracts before parallel writers. Verify disjoint files against the frozen tip. The matching proof IDs and observed paths live in the run's `ROWS.md`.

Wave: 0 sct/obligations
Wave-Status: 0 CLOSED
Estimate: sct/obligations 1.5h 120L 0

- **sct/obligations** · Freeze matched questions and map each relied-on, emerging and experimental capability to its owner, disposition and witness. Verify baseline, guards, catalog and importers. Capture real Sweep, Slice and Probe answers and the viewer's scene membership, payload and gaps. Preserve whole-model scripts, the document-profiler Pod, Room and Takeoff consumers and original CAD curves. Pin Placement behavior before deletion. T0/J1/J2 — mismatched scope or a missing consumer invalidates the comparison. Observe `dotnet/Pe.Revit.Tests`, `tools/space-proof`, `examples/pods/document-profiler` and `ts/products/ducts/contract`.

Wave: 1 sct/geometry sct/observations
Wave-Status: 1 CLOSED
Estimate: sct/geometry 3h 450L 0
Estimate: sct/observations 2h 350L +

Wave 0 closed by its wave report. Wave 1 closed at `6de409084` with geometry and observations merged.

All estimates from wave 2 on are provisional, calibrated from wave 1. Portable geometry took 0.7 h against 3 h, with at most 823 edited production lines excluding pure moves against 450 estimated. Observation work took 2.72 h including failed attempts against 2 h planned, and ended at +321 net.

- **sct/geometry** · Extract double-precision spatial indexing, transforms and query math into a Revit-free library. Keep capture native. Preserve public Sweep's UNKNOWN when it lacks a surface witness. Prove closed-solid containment separately for routing. T1/J2 — test open shells, sparse reach, vertical probes, exact slices, mirrored winding, loaded links and raw room boundaries. Observe proposed `dotnet/Pe.Space`, `dotnet/Pe.Revit.Space/{Bvh,Types,Verbs,TriangleBox,SceneFocusIndex}.cs`, `dotnet/Pe.Shared.RevitData/Space`, Partition and Takeoff. Own solution and portable test references. Freeze shared geometry and evidence signatures on the common base before forking. Leave SpaceWorld to observations.
- **sct/observations** · Compare SDK keys exactly. Order each admitted edit once per opening in `dotnet/Pe.Revit`. Preserve the SDK filter, empty rollback, idle checks, save, rekey, close and link lifetimes. Invalidate synchronously. Copy bounded values off-thread for private history with gap intervals and witnessed receipt IDs. Cap IDs, queue and retained bytes. Own `AppCore.cs`, `DocumentCacheMaintenance.cs`, `SpaceWorld.cs`, `DocShadow.cs` and change handling in `SyncDigestStore.cs`. Preserve FamilySnapshotStore validation, Parameter Links updater, raw effect monitoring, script save holds and sync status. Check subscription teardown and rekey collisions. T2/J3 — rollback, delete, late completion or reopen must defeat stale reuse.

Wave: 2 sct/acquisition sct/reuse
Wave-Status: 2 CLOSED
Estimate: sct/acquisition 1.5h 950L +
Estimate: sct/reuse 3.5h 650L +

Acquisition keeps its first calibration, with added time for native and host proof. Reuse is a replacement writer after a rejected attempt, budgeted at 3.5 h and 650 changed production lines from that attempt's 3.5 h and 657 lines, in two reviewable commits: transport and invalidation first, then conditional reuse and bounded storage. Original uncalibrated figures, kept for comparison: acquisition 3h 750L +, reuse 2h 300L +.

- **sct/acquisition** · Build on the shared partition reader. Keep the distinct focus, overview, reach and import rules for scene and query planning. Use bounded warm metadata, operation-owned meshes and immutable disk records. Preserve live IDs, links, levels affecting CAD, worksets, options, cropped multi-solid DirectShapes and transforms. Keep exact inputs separate from display projection. T1/T3/J1 — compare matched geometry and native calls. Verify existing bytes on deduplication. Exercise concurrent same-content publication, interruption, corruption and bounded eviction. Own `dotnet/Pe.Revit.Space` including SpaceWorld, `LinkedGeometryStore`, `Scene.cs` and `SpaceSceneOps.cs`. Preserve the scene path, integrity checks and consumers.
- **sct/reuse** · Use one decision for actual Space Sweep and schedule grid snapshots through direct and capability requests. Reuse Fleet, FactClock, read dependencies and heavy cache. Invalidate broadly first, including event loss or overflow with unchanged roster entries. Resolve the exact session, refuse ambiguity and preserve read-only history on direct requests. Verify basis on hits and after asynchronous work. Validate natively or reacquire if continuity is uncertain. Keep dated schedule reads, live cell validation and multi-family apply intact. T2/J3 — compare forced fresh values, bindings and coverage after edits, new members, link reload, disconnect, races, active-view changes and reopen. Check row limits independently of page limits. Own `SpaceOps.cs`, `ts/packages/host-core/src/{reads,cache,fleet}` and host `call-route.ts`, `capability-act.ts`, `schedule-actions.ts`, `heavy-read-stores.ts`, `document-marks.ts` and schedule readers. Freeze shared evidence DTOs before splitting. Keep one owner for catalog generation per tip.

Wave: 3 sct/history sct/routing
Wave-Status: 3 ACTIVE
Estimate: sct/history 4h 900L +
Estimate: sct/routing 2.5h 1200L +

Wave 3 estimates are repriced from waves 1 and 2: implementation ran shorter than estimated and over on lines. Routing still has new behavior to prove, so its time keeps room for verification. Original uncalibrated figures, kept for comparison: history 3h 650L +, routing 3h 900L +.

- **sct/history** · Compare physical changes across two workshared syncs and replay one retained corridor after restart and cache eviction. Exercise two disposable locals, identical content, missed capture, late settlement and edit then undo. Distinguish roster observation from native events and author from synchronizer. Measure bytes and sync time. Keep diagnostic digest comparisons, including nonphysical subjects. T4/J4 — no invented ancestry, false zero diff or lost retained inputs. Own `ElementVersionDigestCollector.cs`, `ElementVersionDigestContracts.cs`, `SyncDigestStore.cs`, `ElementDigestOps.cs`, `pe-services.ts`, `session-inventory.ts`, `host-facts.ts`, `shell-timeline.ts`, receipts and replay reads. Record changes to ADR 0061 in a successor ADR.
- **sct/routing** · Use portable math for diverse 3D candidates and steering. Check the assembled continuous path after every edit, including leads, bends, clearances, connection exemptions and keep-outs. Separate advisory paths from certified answers. T5/J5 — require a usable clear route in the fully covered empty control. Never certify the same route through a keep-out or closed solid in the first foot. Refusal is valid. Exercise a mid-route obstacle, missing coverage and a late edit. Time acquisition, loaded queries and end-to-end steering separately. Coordinate catalog changes with history on the shared base. Own portable routing and `SpaceOps.cs`. No duplicate engine or installer work.

Wave: 4 sct/placement
Wave-Status: 4 ACTIVE
Estimate: sct/placement 2.5h 200L +

Wave 2 closed at `1b0985ef7`. Acquisition took 1.5 hours as forecast. Replacement reuse changed 1,059 production lines against 650 estimated. Track both changed and net lines for Placement. Keep the approved 1,150 changed-line target and +200 net estimate. The current forecast of 1,165 changed lines needs a checkpoint before further production edits. Placement remains paused pending the SDK-backed baseline and independent conversion proof.

- **sct/placement** · Share acquisition and clearance checks. Retain fixed-elevation orthogonal planning, bend limits, takeoffs, risers, stubs, blocker explanations, manual steering, scoped exemptions, Keep and cleanup. Validate live drafts and coverage inside Revit and inspect resulting ducts, fittings, insulation and connector pairs. T5/J6 — test same-title disposable models with opposing connection intent, rollback after recording a solve, a valid hand drag, a late conflict and a keep-out beside a real connection. Reject obsolete clean decisions. Observe `dotnet/Pe.Revit.Placement`, Space and `ts/products/ducts/contract/src/pea-guide.ts`.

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

- 2026-12-15 · Owner approved the five waves and revised contracts. Protect Placement steering and validate the live draft. Standalone and automatic conversions stay held for the same-title solve risk pending independent verification of the fix.
- 2026-12-15 · Owner prioritizes Space, generalized change-aware caching close behind, then Placement. Historical reconstruction is a long-term objective. Preserve useful intermediate evidence with bounded effort.
- 2026-12-15 · Design proposal for verification against [ADR 0061](../../adr/0061-each-fact-has-one-owner-the-timeline-is-a-view.md) — distinguish the occurrence of sync from its digest and shared ancestry. Keep [ADR 0072](../../adr/0072-portable-effect-host-core.md) separation of rebuildable cache and retained history.
- 2026-12-15 · Reference evidence only. The experimental warm scene preserved triangle bytes while cutting acquisition time. All 51 segments in six saved live route options were UNKNOWN. A deterministic lead through a keep-out returned CLEAR while the same solid returned HIT. The three-case deterministic replay reproduced the defect on experimental sources. Establish fresh baseline and candidate evidence separately.
