# The living project map

**Ask Pea for three layouts.** Inspect any one in 3D, compare its engineering consequences, then close Revit and ask something new. Tomorrow, find which option a colleague’s change affected. Adopt one without losing hand edits. Build it only after checking the actual result in Revit.

[Design alternatives](../../adr/0075-design-alternatives-and-rehearsals.md) · [Model knowledge](../../adr/0074-model-knowledge.md) · [Native measurements](READING-REVIT.md) · [Owner decisions](LEDGER.md)

## Nouns and invariants

```text
SDK identity, edits + native reads + verified files → dated observations
Work checkpoint → A / B / C → selected edits + any rehearsed effects
                         ↓
             One view of the chosen design
             ├─ Space → queries, scenes, picks
             ├─ Domain reads → calculations, grids, dependencies
             └─ Timeline → evidence, intent, decisions and outcomes
```

- The host publishes immutable bytes before references. Distinguish occurrence, content, placement and searched extent. Empty space is evidence. Missing evidence stays visible. Never equate an unsaved element version with content.
- The SDK owns change order and native lifetimes. Space owns geometry. Each domain decides relevance from the same changes. A new entrant can matter to a region that contained nothing. Preserve uncertainty when the interval is incomplete.
- The external engine answers exploration online and offline. Revit acquires native facts, performs rehearsals and verifies writes. Reuse the same portable math for final checks. Only the actual opening sees unsaved changes.
- Start from landed main `b41e7db7b`. Treat Turbo `9f9fee99f` as experimental evidence. Recover ideas individually. Never introduce its two incompatible PESB layouts or a second router.

## Ordered deletable slices

Estimates cover hours, approximate production lines touched and net direction. Reprice after the experiments. J numbers identify real journeys. Paths include callers and shared contracts where they affect the answer.

Wave: 0 lp/measure lp/rehearse-probe
Estimate: lp/measure 3h 0L 0
Estimate: lp/rehearse-probe 5h 0L 0

**J0 · Establish the comparison.** In `tools/space-proof` drive real Chromium and Pea on the same pinned Chadds corridor, Cleremont rotated RVT placements and Walden missing links. Choose native witnesses before seeing product output. Verify actual response bodies, picked subjects and coordinates. Inject a refused probe, swapped scene and old route. The checker must reject all three even on exit zero. Price current owners and last callers before replacement.

**J1 · Determine where rehearsal works.** On disposable copies run the same Placement conversion and bespoke script. Compare regenerate then rollback, inner commit then group rollback, and a real build on another copy. Use only applicable arms. Observe `Pe.Revit.Scripting`, `Pe.Revit.Placement`, `Pe.Revit/Operations`, SDK `Documents` and `Pe.Revit.Tests/Proofs`.

| Experiment | Decision it controls |
|---|---|
| Compare actual fittings, connector topology, schedule cells, system flow, connectivity and pressure at each stage. | Admit each method only for facts matching the real build. Record unsettled calculations as unknown. |
| On a private file central compare all owned elements and worksets before and after existing-element edits and an additive terminal connection. Include a known borrowing control. | Any new borrowing rules out that in-place case. No inference from file central to cloud. |
| Change a type, joined host and terminal. Compare event IDs with independently enumerated geometry and calculated changes on a small model. Include a nested rollback. | Use IDs to find candidates. Widen a missed search or report its gap. Avoid a full scan on every ordinary script. |
| Start dirty, edit twice, delete a draft, restore. Repeat 20 times. Check geometry, draft identity, ownership, cache reuse, latency and retained RAM. | A phantom obstacle, lost edit or unconfirmed rollback fails. Measure recovery after close. Preserve normal invalidation on uncertain edits. |
| Compare three options on one warm detached worker against in-place attempts. Include startup, model opening, links, cancellation and memory after shutdown. | Use isolation where justified. Label the exact saved basis. If a faithful copy cannot be acquired, keep sketches available and decline native rehearsal. |

Wave: 1 lp/evidence lp/ifc
Estimate: lp/evidence 6h 1900L +
Estimate: lp/ifc 4h 750L +

**J2 · Grow coverage.** Acquire adjacent A and B, then ask across both. Remove a thin strip and expect a gap. Move a link, edit twice without saving and reopen. Reuse matching source-local bytes across placements. Compare with fresh extraction. Prioritize the requested area, yield between new chunks, cancel and resume without re-exporting the prefix. Observe SDK `Documents`, `dotnet/Pe.Shared.RevitData/Space`, `Pe.Revit.Space`, `ts/packages/host-core/src/space` and host blob storage.

**J3 · Skip expensive IFC expansion.** Bind the actual Chadds file to its source revision, units and placement. Compare independent native surfaces and picks, including a deliberately offset placement, replacement and unsupported shapes. Only verified coverage may inform exploratory answers. Keep native acquisition for RVT, missing or unsupported inputs. Kill the adapter if real end-to-end benefit disappears. Observe `Pe.Space`, `Pe.Revit.Space/Partition.cs` and `ts/apps/host/src/local`.

Wave: 2 lp/engine lp/picture
Estimate: lp/engine 7h 3500L -
Estimate: lp/picture 5h 2000L -

**J4 · One spatial engine.** A focus-element request must produce reusable evidence. Restart the host with Revit closed. Ask new census, slice, probe, sweep and route questions from Pea and a Pod. Check bounded answers, omissions, containment, witnesses and zero native calls. Exercise the installed runner without a checkout. Observe `dotnet/Pe.Space`, `Pe.Space.Runner`, `Pe.Revit.Global/Services/Host/SpaceOps.cs`, `host-core/src/space`, `space-runner.ts` and `product.payloads.json`.

**J5 · One picture.** In `ts/apps/web/src/scene` and `ts/products/ducts` drive overview → detailed → extend reach → orbit → cut → pick → another system → return. Compare picked IDs, transforms and dimensions against J4 and native truth. After an edit, acquire only affected or missing inputs where proven. Reuse the same geometry for scene projection. Measure wire size and decode before choosing a codec. Preserve the document-profiler Pod.

Wave: 3 lp/work lp/domains
Estimate: lp/work 5h 1500L +
Estimate: lp/domains 6h 2300L -

**J6 · Fork a decision.** Save three named fan, duct and schedule alternatives from one checkpoint. Preserve related Work, script content, inputs and evidence through eviction, restart and undo-history pruning. Change a hand-edited field and adopt one option. A silent overwrite, partial adoption or Revit mutation fails. Observe `host-core/src/history`, `host-core/src/journal`, `host-contracts/src/agent` and `pe-routes.ts`.

**J7 · One edit, different answers.** Move a family into an empty route. Prove the route changes while family definitions survive. Change airflow without moving geometry. Compare schedule, Ducts and Fans results to fresh readings. Show an unrelated edit avoids native work in a mature non-spatial consumer. Include a type change and missing interval. Observe `DocShadow.cs`, `ts/products/families`, `ts/products/ducts`, `schedule-actions.ts`, `heavy-read-stores.ts` and `host-core/src/cache`.

Wave: 4 lp/alternatives lp/native
Estimate: lp/alternatives 5h 1500L +
Estimate: lp/native 6h 2000L +

**J8 · Ask about an unbuilt design.** Move a fan from outside the question into an observed aisle, replace a duct and add a proposed pipe. Resolve edits before filtering. Check both positions, a clash between proposals and an untouched sibling placement. Pea and the web must agree. Switch back to observed reality. Observe `Pe.Space`, host view selection, web scene and Work.

**J9 · Learn from rehearsal.** Use J1’s surviving methods. Materialize the specified edits, collect the changed region and named system readings, then verify restoration. Reconcile a Revit-created fitting once. Ask a new section question offline inside that region. Edit the recipe and show the old rehearsal only in history. Real-model lookups must never return trial facts. Interrupt a run and check actual state. Observe J1 paths, SDK, `DuctHealer.cs`, fan assignment and publication.

Wave: 5 lp/timeline lp/build
Estimate: lp/timeline 5h 1800L +
Estimate: lp/build 4h 1250L 0

**J10 · Page through the decision.** In Timeline compare all three options with the original and today. From two private locals sync an obstacle into the chosen route, repeat identical content, miss a capture, restart and clear disposable cache. Identify the affected proposal and why. Preserve distinct events, gaps, dated pictures and links to Work, scripts and receipts. Observe `sync-handoff.ts`, `shell-timeline.ts`, `ts/apps/web/src/work`, sync digests and checkpoint history.

**J11 · Build the winner.** Recheck live targets. Add a late blocker, catch refusal and inspect the retained draft and absence of partial fittings. Remove it, convert, verify actual joints and clearance against the rehearsal, Keep, undo and reopen. Exercise automatic conversion. A real action gets its own receipt. Sync remains separate. Observe `Pe.Revit.Placement`, scripting, Space and Work retirement.

## Deletion criteria

| Retire at the owning cut | Evidence that must survive |
|---|---|
| J2–5 · Repeated scene generation per acquisition slice, duplicate spatial lookup in `SessionAcquisition` and `CroppedPictures`, newest-single-capture selection in `replay.ts` | Warm reuse, bounded storage, corrupt/missing chunks, honest partial coverage, responsive browser and clean shutdown |
| J4–5 · Separate live and offline question dispatch, redundant scene encoding and staging once the replacement serves every caller | Installed and script access, native accuracy, profiler compatibility and GPU resource cleanup |
| J6–7 · Competing freshness guesses and duplicate history copies for migrated reads | Domain-specific dependencies, saved readings, hand edits and unknown intervals |
| J8–11 · Duplicate rollback orchestration in supported previews and independent proposal collision decisions | Domain checks, ownership protection, failure diagnostics, rollback and live verification |

Aim for net production shrinkage. Count production and tests separately against the frozen base. Record last caller, actual net change and the new capability paying for any growth per cut. Collapse duplicate harnesses when a real drive catches the original failure. Carry no permanent second owner for an experiment.

## Risk tier per surface

- **Critical** — SDK identity, worksharing, retained evidence, atomic adoption, scripts and writes. Use disposable models. File, network and other-document effects can escape transaction rollback. Never claim arbitrary code is isolated by rollback.
- **High** — installed runner, IFC transforms, coverage, public contracts. A sketch or dated observation never authorizes a write.
- **Measured throughout** — compare equal workloads from J0. Record first useful picture, varied warm questions, edit then ask, total wall time, longest and cumulative Revit holds, retained process memory and bytes. A shorter maximum stall alone cannot win. One minute once can be tolerable, two are marginal, three mostly blocked or repeated 20-second interruptions are poor.

## Decision log

- 2026-12-17 · Personal first. Space and the picture lead, general caching follows closely, Placement proves action. Timeline is a deliverable. Migrate mature consumers while preserving Takeoffs and Partition for their later redesign.
- 2026-12-17 · Pea can initiate useful rehearsals within measured budgets. Prefer nearby opportunistic acquisition. Defer continuous whole-project learning, persistent autonomous workers, team replication, archive backfill, general merge and arbitrary reversible mutation.
- Open until J1 · Native method per fact, worker break-even and SDK treatment of confirmed temporary edits. Record the measured choice here. A failed optimization leaves the supported path in place.
