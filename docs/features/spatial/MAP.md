# Model knowledge map

[Decision](../../adr/0074-model-knowledge.md) · [Native evidence](READING-REVIT.md) · [Owner rulings](LEDGER.md)

**One project, two customers.** Open the web 3D picture, inspect a fitting and ask Pea for another route through that same space. Move an obstacle. Both should explain the change, reuse unaffected work and agree about what is still unknown.

## Nouns and invariants

- Fix source, opening, change order and session guarantees in Pe.Revit.Sdk, including installed components. Space owns geometry and coverage. Family Foundry owns family meaning. Host owns publication and process management. Keep rendering and picking in the web client.
- One SDK change stream replaces the three direct cache listeners in SpaceWorld, DocumentCacheMaintenance and SyncDigestStore. Preserve sync thresholds, immediate eviction, rekey and close. Avoid a second edit clock in the host.
- Persist searched regions, source-local inputs, each placement and omissions. A scene can inform routing only to its proven coverage. A surface miss cannot rule out containment. Native-only curves stay native.
- References only, in Git by SHA: original picture, sidecar and worker `587158046`, parked integration `74f455c15` from `826eff15d`, Placement `bb837ede9`. Reuse proven behavior selectively. Keep their maps, conflicting ADR numbers and speculative test suites out.

## Ordered deletable slices

Provisional hours, production lines touched and expected net direction. Each row names the journey that could disprove it and the paths to observe.

Wave: 0 mk/baseline
Estimate: mk/baseline 2h 0L 0

**J0 · Fix the instrument.** Adapt [the browser drive](../../../tools/space-proof/picture.ts) under [acceptance](../../../tools/acceptance.py) with web enabled. Record actual page requests. Replace fixed sleeps, the stale link-box sequence and broken scope-ids import. Rehearse on main. Compare the original experiment on matching workloads only.

Wave: 1 mk/edits mk/space mk/picture
Estimate: mk/edits 3h 600L +
Estimate: mk/space 5h 3000L +
Estimate: mk/picture 3h 850L 0

**J2 · One observation.** Land the shared SDK contract first. Drive consecutive unsaved edits, another opening, undo and empty-ID rollback. A false “unaffected” or a surviving parallel tracker fails. Observe SDK `Pe.Revit.Loader/Documents`, Pe.Tools `dotnet/Pe.Revit`, `Pe.Revit.Global/Services/Host` and `Pe.Revit.Space/SpaceWorld.cs`.

**J1 · Space and web picture.** Share acquisition across the actual picture and varied Pea questions. Port containment and route search here. Prove a useful pinned detour on a real terminal pair. Refuse false clearance across an unseen corner or missing link. Observe `dotnet/Pe.Space` (new), `Pe.Revit.Space`, `Pe.Shared.RevitData/Space`, `ts/apps/web/src/scene`, `ts/products/ducts` and the document-profiler Pod.

Wave: 2 mk/relevance
Estimate: mk/relevance 4h 850L +

**J3 · One edit, two domains.** Place a family instance in an empty route. Pea must explain both the obstacle and count change from the same edit. Main already reuses authored families. Also show a known-unaffected host read avoids Prepare and Extract. Change a type and delete an instance. Compare with fresh reads. Observe `Pe.Revit.DocumentData/Families`, `ts/products/families/host`, `heavy-read-stores.ts` and `host-core/src/cache`.

Wave: 3 mk/offline
Estimate: mk/offline 5h 1500L +

**J4 · Close Revit.** Restart the host, ask a new covered question, then cross the boundary. Resolve dated observations before live session selection. Require zero Revit calls, honest gaps and the same geometry in scripts. Verify a packaged Pe.Space runner in Sandbox without a checkout. Observe `ts/apps/host/src/local`, host-core, MCPs, scripting and `product.payloads.json`.

Wave: 4 mk/history mk/acquire
Estimate: mk/history 4h 1100L +
Estimate: mk/acquire 4h 850L +

**J5 · Revisit a sync.** Two locals of a disposable central. Move a wall, sync both, undo, repeat identical content, miss a capture, restart and evict cache. Check the exact wall and distinct syncs in Timeline. Replay a new question from retained data. Preserve handoff while the host is down. Observe `Pe.Revit.DocumentData/Versions`, `ElementDigestOps`, `SyncDigestStore` and `shell-timeline.ts`.

**J6 · Protect designing.** Begin measuring in J1. Compare incremental collection with an automatic saved-model worker on the same expensive backlog. Include startup, worker document close, memory recovery, cancellation and priority changes. Require measured benefit before expanding dispatch. A worker cannot replace unsaved data. Concurrent cloud opens have precedent. Verify revision and links separately. Observe `adaptive-work.ts`, family worker, SDK lifecycle and `Partition.cs`.

Wave: 5 mk/placement
Estimate: mk/placement 5h 1600L -

**J7 · Build the route.** Drag a draft, add a late obstacle and catch a failed Commit inside a script. Verify the draft survived and no partial fittings remain. Remove the obstacle, convert, inspect actual joints and clearance, Keep, undo and reopen. Exercise automatic conversion too. Observe `dotnet/Pe.Revit.Placement`, scripting and Space.

## Deletion criteria

| Replace | Proof before removal |
|---|---|
| Three listeners, duplicate family and host freshness guesses | J2/J3 preserve unrelated browser, parameter and apply protections. |
| Revit pack writer, lock and prune policy, duplicate web coverage decisions | J1/J4 preserve warm parity, offline behavior, corruption and eviction handling. Host publishes bytes before references. Preserve GPU resource caching. |
| Independent snapshot lookup and corridor copies | J5 preserves retained evidence and gaps. |
| Placement Router, Obstacles, collision decisions in Report.Scan and last-solve file authority | J7 covers Engine, DuctPlacer and Fluent. Preserve pins, construction constraints and comparison reports. |

### Minimum real drive

1. **Freeze the answer key first.** On a disposable central with two locals, the independent driver records a fitting, path and bounds directly from Revit. Choose these before seeing product IDs or crop. Keep the same question throughout.
2. **Follow one edit.** In B add an instance inside A's empty path. Record its native identity and geometry. Sync both. Check the picture's pick, Pea's withdrawal of the route, a viable detour, the family count and a refused conversion with the draft intact. Undo in B and sync again. Reopen and distinguish three syncs even when first and last look alike. With Revit closed, ask about the middle state and a region outside coverage.
3. **Challenge the checker.** Substitute the old route and picture for the middle state. The same checker must catch the specific intersection or missing obstacle even with revision labels hidden. Check rotated placements on Cleremont, CAD heights, enclosed solids, actual joints and persisted Takeoff areas separately.
4. **Time a busy project separately.** Chadds with dense IFC loaded. In Chromium, SA 7 Overview → Detailed → radius change → orbit → cut → pick → EX 7 → return. Probe, slice and sweep the same place, then extend beyond coverage. Compare cold, varied warm, post-edit and reopened runs without expensive reference reads. Measure first successful pick, detail readiness, Pea latency, longest and cumulative stalls, native walks, disk and retained memory after query and close. Require improvement beyond baseline noise in both products. Report cold penalties.

### Test cuts

- Leave the twelve experimental Host files behind. Use the existing [publication](../../../ts/apps/host/tests/host-publication.test.ts) and [storage](../../../ts/packages/host-core/tests/cache-history.test.ts) harnesses for unique custody, dispatch and recovery obligations.
- Fold overlapping scene checks into [scoped reads](../../../dotnet/Pe.Revit.Tests/Proofs/SpaceScopedVerbProofTests.cs). Keep independent geometry controls and [interrupted writes](../../../dotnet/Pe.Revit.Tests/Proofs/SpaceGeometryOwnershipProofTests.cs) through cutover.
- One Placement fixture. Combine repeated happy paths. Keep caught conversion failures distinct from escaped exceptions because script rollback can mask partial conversion. Remove a unique witness only after its replacement catches the original failure. Count net production and tests separately against main.

## Risk tier per surface

Highest stakes here are SDK identity, loss of retained history, conversion rollback and installed execution. Offline and browser proofs cannot certify native writes.

## Decision log

- 2026-12-16 · Personal first. Shared history, archive backfill, scheduler tuning and wider cleanup follow. Existing unrelated failures may be skipped by matching their baseline signatures.
- Pending · On manual conversion, restore the editable draft on collision or an unresolved required check. Successful Commit stays replaceable until Keep. Automatic success keeps the result.
