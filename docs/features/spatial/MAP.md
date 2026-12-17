# The living project map

**Ask Pea for three layouts.** Pin the crossing that ruled out B. Close Revit, reopen the decision and ask a new section question. Tomorrow, see whether a colleague’s change removes the objection. Adopt one layout without losing hand edits. Check the actual build inside Revit.

[Design alternatives](../../adr/0075-design-alternatives-and-rehearsals.md) · [Model knowledge](../../adr/0074-model-knowledge.md) · [Native measurements](READING-REVIT.md) · [Owner decisions](LEDGER.md)

## Nouns and invariants

```text
Timeline → open a History point (?at=) → inspect the original answers
                  ├─ fork related Work → A / B / C + rehearsed effects
                  └─ select retained observations + exact Work revisions
                                     ↓
           Pea · web · Pods ask about the same selected design
           ├─ Space → queries, scenes, picks and pinned crossings
           └─ Domain reads → calculations, grids and dependencies
```

- The host publishes immutable bytes before references. Distinguish occurrence, content, placement and searched extent. Empty space is evidence. Missing evidence stays visible. Never equate an unsaved element version with content.
- The SDK owns change order and native lifetimes. Space owns geometry. Each domain decides relevance from the same changes. A new entrant can matter to a region that contained nothing. Preserve uncertainty when the interval is incomplete.
- The external engine answers exploration online and offline. Revit acquires native facts, performs rehearsals and verifies writes. Reuse the same portable math for final checks. Only the actual opening sees unsaved changes.
- A saved answer says what was known then. New analysis names the evidence and rules it used. Compare two explicit selections. Keep historical reads local and read-only. Never silently substitute a current model, Work revision or calculation.
- Start from landed main `b41e7db7b`. Treat Turbo `9f9fee99f` as experimental evidence. Recover ideas individually. Never introduce its two incompatible PESB layouts or a second router.

## Ordered deletable slices

Estimates cover hours, approximate production lines touched and net direction. Reprice after the experiments. J numbers identify real journeys. Paths include callers and shared contracts where they affect the answer.

Wave: 0 lp/measure
Estimate: lp/measure 4h 0L 0

**J0 · Establish the comparison.** In `tools/space-proof` drive real Chromium and Pea on the same pinned Chadds corridor, Cleremont rotated RVT placements and Walden missing links. Choose native witnesses before seeing product output. Verify actual response bodies, picked subjects and coordinates. Inject a refused probe, swapped scene and old route. The checker must reject all three even on exit zero. Price current owners and last callers before replacement.

While Windows runs, trace Capture → `?at=` → Compare → Restore through `history-rail.tsx`, both read doors, `checkpoint-history.ts`, `call-route.ts` and `work-rows.ts`. Record a reading, change Work without rereading and capture again. Measure list, open and storage costs. Decide what stays, moves or dies before J2. Specify how saved answers, exact Work, retained evidence and trial identities are selected. Baseline failures here guide J4–10.

Wave: 1 lp/evidence lp/rehearse-probe
Estimate: lp/evidence 6h 1900L +
Estimate: lp/rehearse-probe 5h 0L 0

**J1 · Determine where rehearsal works.** Land the experiment harness in Wave 1. The single Windows driver interleaves its runs with J2–7 across Waves 1–3. Only `lp/native` and dependent build checks wait for the results. Preserve conservative rollback invalidation until proven safe to narrow.

On disposable copies run the same Placement conversion and bespoke script. Compare regenerate then rollback, inner commit then group rollback, and a real build on another copy. Use only applicable arms. Observe `Pe.Revit.Scripting`, `Pe.Revit.Placement`, `Pe.Revit/Operations`, SDK `Documents` and `Pe.Revit.Tests/Proofs`.

| Experiment | Decision it controls |
|---|---|
| Compare actual fittings, connector topology, schedule cells, system flow, connectivity and pressure at each stage. | Admit each method only for facts matching the real build. Record unsettled calculations as unknown. |
| On a private file central compare all owned elements and worksets before and after existing-element edits and an additive terminal connection. Include a known borrowing control. | Any new borrowing rules out that in-place case. No inference from file central to cloud. |
| Change a type, joined host and terminal. Compare event IDs with independently enumerated geometry and calculated changes on a small model. Include a nested rollback. | Use IDs to find candidates. Widen a missed search or report its gap. Avoid a full scan on every ordinary script. |
| Start dirty, edit twice, delete a draft, restore. Repeat 20 times. Check geometry, draft identity, ownership, cache reuse, latency and retained RAM. | A phantom obstacle, lost edit or unconfirmed rollback fails. Measure recovery after close. Preserve normal invalidation on uncertain edits. |
| Compare three options on one warm detached worker against in-place attempts. Include startup, model opening, links, cancellation and memory after shutdown. | Use isolation where justified. Label the exact saved basis. If a faithful copy cannot be acquired, keep sketches available and decline native rehearsal. |

**J2 · Grow coverage.** Acquire adjacent A and B, then ask across both. Remove a thin strip and expect a gap. Move a link, edit twice without saving and reopen. Reuse matching source-local bytes across placements. Compare with fresh extraction. Prioritize the requested area, yield between new chunks, cancel and resume without re-exporting the prefix. Observe SDK `Documents`, `dotnet/Pe.Shared.RevitData/Space`, `Pe.Revit.Space`, `ts/packages/host-core/src/space` and host blob storage.

Land one host selection rule here, shared by J4–10. Resolve the document, live opening or History point, evidence set, exact Work revisions, optional alternative revision and observed or rehearsed origin. Reject a wrong document or trial passed as reality even with an exact observation ID. Observe `host-contracts/src/operation-types.ts`, `host-core/src/space/replay.ts` and both read doors.

Bind immutable input references when evaluating a retained answer. At capture distinguish those inputs from current Work. Verify both J0 revisions survive undo pruning and cache eviction. Keep A, then acquire B. Reopening the point still shows A’s original omissions. Only separately labelled analysis may use B after proving compatible source revisions and transforms. Measure retained bytes and eviction in `host-core/src/history` and `host-core/src/cache` before choosing budgets.

Wave: 2 lp/engine lp/picture
Estimate: lp/engine 8h 3800L -
Estimate: lp/picture 6h 2300L -

Before parallel edits, `lp/engine` lands the shared geometry and scene contract on the wave base. It owns incremental acquisition, scene projection and encoding. `lp/picture` owns web decoding, interaction and pins. Measure wire size and decode time before changing codecs.

**J4 · One spatial engine.** A focus-element request must produce reusable evidence. Restart the host with Revit closed. Ask new census, slice, probe, sweep and route questions from Pea and a Pod. Check bounded answers, omissions, containment, witnesses and zero native calls. Exercise the installed runner without a checkout. Observe `dotnet/Pe.Space`, `Pe.Space.Runner`, `Pe.Revit.Global/Services/Host/SpaceOps.cs`, `host-core/src/space`, `space-runner.ts` and `product.payloads.json`.

From a recorded point retrieve a saved result, ask a never-recorded section question and cross the retained boundary. Expect the original, a new dated answer and a gap respectively. Check the historical request through `web-kernel/src/host/runtime.ts`, `reads/door.ts` and `call-route.ts`. Keep ordinary live dispatch and native writes blocked. Never strip the History header to get a result.

**J5 · One picture.** In `ts/apps/web/src/scene` and `ts/products/ducts` drive overview → detailed → extend reach → orbit → cut → pick → another system → return. Compare picked IDs, transforms and dimensions against J4 and native truth. After an edit, acquire only affected or missing inputs where proven. Reuse the same geometry for scene projection. Preserve the document-profiler Pod.

Pin a real crossing. After restart reopen its placed subject, path, station, section, camera, measurement and omissions in Chromium. Have Pea identify the same obstruction. Hide it locally and repeat the sweep. Visibility cannot change the answer. Keep sampled gaps distinct from the full clearance verdict. J8 and J10 reuse this pin.

Wave: 3 lp/work lp/domains lp/ifc
Estimate: lp/work 7h 2100L +
Estimate: lp/domains 6h 2300L -
Estimate: lp/ifc 4h 750L +

**J3 · Decide whether to bypass IFC expansion after J5.** Reuse J5’s Chadds timings and memory measurements. If native IFC acquisition no longer causes material stalls or retained memory pressure, close J3 with the measured decision and zero adapter code. Otherwise compare Turbo’s direct reader on the same workload through the new engine and picture. Keep it only for a measured end-to-end benefit with verified coverage.

Bind the file to its source revision, units and placement. Compare independent native surfaces and picks, including a deliberately offset placement, replacement and unsupported shapes. Keep native acquisition for RVT, missing or unsupported inputs. Observe `Pe.Space`, `Pe.Revit.Space/Partition.cs` and `ts/apps/host/src/local`. J6–9 can proceed independently.

**J6 · Fork a decision.** Fork three named layouts from one checkpoint. Preserve fan and duct Work, schedule evidence, script content and pins through eviction, restart and undo pruning. Observe `host-core/src/history`, `host-core/src/journal`, `host-contracts/src/agent`, `pe-routes.ts`, `ScheduleContracts.cs` and `heavy-read-stores.ts`.

Resolve one type parameter through a grouped schedule and a second product view. Show other affected instances. Stage once through its owner. Change the same target by hand through the other view, plus an unrelated field. Adoption must expose the conflict without partial writes. Resolve and retry. Both views agree, the unrelated edit and sibling option survive, Revit is unchanged. A cached schedule reading cannot serve as editable Work. Preserve explicit single-route Restore separately.

**J7 · One edit, different answers.** Move a family into an empty route. Prove the route changes while family definitions survive. Route equivalent Fans and Ducts walks through one acquisition owner. Count validation calls separately from extraction. An unrelated edit must avoid re-extraction. Exercise a relevant type change and force a fresh read on a missing interval. Compare schedule, Ducts and Fans results to fresh readings. Observe `DocShadow.cs`, `ts/products/families`, `ts/products/ducts`, `schedule-actions.ts`, `heavy-read-stores.ts` and `host-core/src/cache`.

Repeat J0’s mismatched reading with a real fan calculation. Preserve its original inputs and result. Show that the proposed airflow needs recalculation while geometry remains usable. Withhold a required input, then supply it. Only the new calculation can answer for the changed design.

Wave: 4 lp/alternatives lp/native
Estimate: lp/alternatives 5h 1500L +
Estimate: lp/native 6h 2000L +

**J8 · Ask about an unbuilt design.** Move a fan from outside the question into an observed aisle, replace a duct and add a proposed pipe. Resolve edits before filtering. Check both positions, a clash between proposals and an untouched sibling placement. Pea and the web must agree. Switch back to observed reality. Observe `Pe.Space`, host view selection, web scene and Work.

**J9 · Learn from rehearsal.** Use J1’s surviving methods. Materialize the specified edits, collect the changed region and named system readings, then verify restoration. Reconcile a Revit-created fitting once. Ask a new section question offline inside that region. Edit the recipe and show the old rehearsal only in history. Real-model lookups must never return trial facts. Interrupt a run and check actual state. Observe J1 paths, SDK, `DuctHealer.cs`, fan assignment and publication.

Wave: 5 lp/timeline lp/build
Estimate: lp/timeline 6h 2100L +
Estimate: lp/build 4h 1250L 0

**J10 · Page through the decision.** From Timeline in web and Pea, find why B was rejected. Open its `?at=` link, inspect J5’s crossing, ask a new question offline and fork from the point. Compare all options with the original and today. Verify actual Work values and measurements on each side, including after navigation back to live. A comparison banner alone proves nothing.

From two private locals sync an obstacle into the chosen route, repeat identical content, miss a capture, restart and clear disposable cache. Identify the affected proposal and why. Preserve distinct events, gaps, dated pictures and links to Work, scripts and receipts. Observe `sync-handoff.ts`, `shell-timeline.ts`, `ts/apps/web/src/work`, `reads/history-routes.ts`, sync digests and checkpoint history.

**J11 · Build the winner.** Recheck live targets. Add a late blocker, catch refusal and inspect the retained draft and absence of partial fittings. Remove it, convert, verify actual joints and clearance against the rehearsal, Keep, undo and reopen. Exercise automatic conversion. A real action gets its own receipt. Sync remains separate. Observe `Pe.Revit.Placement`, scripting, Space and Work retirement.

## Deletion criteria

| Retire at the owning cut | Evidence that must survive |
|---|---|
| J2–5 · Repeated scene generation per acquisition slice, duplicate spatial lookup in `SessionAcquisition` and `CroppedPictures`, newest-single-capture selection in `replay.ts` | Warm reuse, bounded storage, corrupt/missing chunks, honest partial coverage, responsive browser and clean shutdown |
| J4–5 · Separate live and offline question dispatch, redundant scene encoding and staging once the replacement serves every caller | Installed and script access, native accuracy, profiler compatibility and GPU resource cleanup |
| J2–4 · Independent History and Space selection, unconditional “current” labels and duplicate retained payloads | Keep a checkpoint readable with an explicit gap when one optional source is missing. Preserve local access and write fences. |
| J6–7 · Duplicate walk acquisition in `fans/fan-calc.ts` and `retained-snapshot.ts`, competing freshness guesses and editable copies of projected values | Trace schedule readings to their source, reconcile one edit per target and retain original results and unknown intervals. |
| J10 · Per-widget overrides of the selected inputs across Compare, Work and Picture | One J2 selection per side. Preserve recorded links, Capture, Restore, return to live and after-write history. |
| J8–11 · Duplicate rollback orchestration in supported previews and independent proposal collision decisions | Domain checks, ownership protection, failure diagnostics, rollback and live verification |

Aim for net production shrinkage. Count production and tests separately against the frozen base. Record last caller, actual net change and the new capability paying for any growth per cut. Collapse duplicate harnesses when a real drive catches the original failure. Carry no permanent second owner for an experiment.

## Risk tier per surface

- **Critical** — SDK identity, worksharing, retained evidence, atomic adoption, scripts and writes. Use disposable models. File, network and other-document effects can escape transaction rollback. Never claim arbitrary code is isolated by rollback.
- **High** — installed runner, IFC transforms, coverage, public contracts. A sketch or dated observation never authorizes a write.
- **Measured throughout** — compare equal workloads from J0. Record first useful picture, varied warm questions, edit then ask, total wall time, longest and cumulative Revit holds, retained process memory and bytes. A shorter maximum stall alone cannot win. One minute once can be tolerable, two are marginal, three mostly blocked or repeated 20-second interruptions are poor.

## Decision log

- 2026-12-17 · Personal first. Space and the picture lead, general caching follows closely, Placement proves action. Timeline is a deliverable. Migrate mature consumers while preserving Takeoffs and Partition for their later redesign.
- 2026-12-17 · Extend History in place where it earns its keep. Cleanroom examples constrain the design. Defer product promotion, a general editing framework and a shell redesign.
- 2026-12-17 · Pea can initiate useful rehearsals within measured budgets. Prefer nearby opportunistic acquisition. Defer continuous whole-project learning, persistent autonomous workers, team replication, archive backfill, general merge and arbitrary reversible mutation.
- Open until J1 · Native method per fact, worker break-even and SDK treatment of confirmed temporary edits. Record the measured choice here. A failed optimization leaves the supported path in place.
