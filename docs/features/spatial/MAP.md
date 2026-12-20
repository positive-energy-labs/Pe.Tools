# The measured speed map

**Measure first, then land only what earns its lines.** An overnight experiment found large speed wins for linked-model pictures and Pea's routing questions, in about 15,000 new production lines. It measured against `09b1d669f`. Main is 507 commits past that and already carries three of its five fixes. This map re-lands the rest as the smallest version that works on today's main: about 600 lines, or about 2,500 with a fresh direct IFC reader.

[Living Project decisions](LEDGER.md) · [Reading Revit](READING-REVIT.md) · [Model knowledge](../../adr/0074-model-knowledge.md)

## Nouns and invariants

```text
Measure  where today's wait goes, on real firm models, split by phase
Port     four small fixes that are still missing on main
Ask      Pea's routing questions on the biggest models
IFC      a fresh, small direct reader on the shared pipeline
Next     the largest wait the measurement shows, from a fixed list
Ship     main moves · one installer build · pre-release 0.7.46
```

- **Base.** Main `388afe070` is the start and the line-count zero. The experiment's branches are reference only and are never merged or cherry-picked. Each mechanism is written fresh against today's code.
- **Line limit.** The run ends at or under 2,600 production lines over `388afe070`. That total and each `Estimate` line are limits. A `+` number is the most a slice adds. Only the owner raises one, and the request quotes the wait it would buy.
- **Counting.** Production is every line under `dotnet/`, `ts/`, `build/` and `tools/` that ships or runs in the product. Tests, fixtures, proofs, docs, generated files and `tools/space-proof` are verification. The brief carries the one command that applies this by path. The integrator prints both totals after every merge.
- **One instrument.** Every speed number comes from the eight-step picture journey in `tools/space-proof/picture.ts`, in real Chromium against live Revit, on the one Windows desk. Three samples per step on one day, on a quiet desk, reported as the median with all three shown. A cold number starts from a fresh Revit process. A number from a script, a synthetic scene or Linux is information, never a gate.
- **Earn the lines.** Each slice over 50 lines names one number it moves. If the median does not move by 10% on at least one proof model, or any proof model gets 5% slower, the slice is reverted, not tuned. One fix round per slice.
- **Proof models.** Eight firm models, named in the brief and never in git. The measurement times all eight. Later slices prove on six: Chadds and a second, giant-object IFC model; Cleremont and a 40-link townhouse model for repeated Revit links; a 2.3 GB single-link model for memory; and a Revit 2026 model whose IFC link sits rotated in its host. Each model runs in its own Revit year. Models are copied out of the cloud folder to local staging and never opened in place.
- **One pipeline.** A new geometry source hands over triangles per element, with identity and a placement, and uses the cache, crop, question and picture paths every other source uses. No slice adds a private file format, spatial index, query engine, wire format or second store.
- **No switches.** No environment-variable switch, no dual path, no bench scaffolding in production code. A mechanism is on, or it is not in the tree.
- **Wrong is worse than slow.** Geometry shown in the wrong place, or stale geometry shown as current, fails a slice whatever its speed. Direct IFC geometry is labelled approximate and never decides a clearance or a write; native Revit still does.
- **Review.** One review per slice where this map names one, by a non-author on a different provider, Anthropic or Google only. A finding is fixed only when it names the steps an ordinary designer takes to hit it and what they lose. Everything else is one backlog line.
- **Cloud builds.** One installer candidate build for the pre-release. Nothing else runs on Blacksmith.

Out of scope, kept for after this run: cutting openings and booleans in IFC geometry, the three-route proposer, showing heavy links while Revit keeps them unloaded, a compact wire format and sending repeats once, a direct DWG reader, decoding off the main thread, cross-session memory in a second store, and the pre-release rows the last run left unproven that need a person or a recorded designer day.

## Ordered deletable slices

Wave 0 measures on the desk while writers land the small ports and write the IFC reader on Linux. A later slice starts when the row that gates it is stamped. The desk is one PC and is offline for hours at a time: a row that needs Revit waits for it and never blocks a writer.

Wave: 0 measure/before port/small ifc/reader
Wave: 1 ask/by-reference fix/switch-frame
Wave: 2 next/largest-wait
Wave: 3 ship/prerelease
Estimate: measure/before 8h 0L 0
Estimate: port/small 2h 40L +
Estimate: ask/by-reference 6h 300L +
Estimate: ifc/reader 16h 1800L +
Estimate: fix/switch-frame 3h 80L +
Estimate: next/largest-wait 6h 300L +
Estimate: ship/prerelease 4h 0L 0

**M1 · Measure today's main (`measure/before`).** Driver only, at `388afe070`, no production code. One row each:

| Row | What is recorded |
|---|---|
| M1-a | The eight picture steps on all eight models, three samples, each settle split into Revit read, Host, fetch, decode, preparation (normals, edges and veil apart), upload and context-line rebuild. Chadds first picture is about 35 s against a 32 s limit; this row says where it goes. |
| M1-b | Cold after a Revit restart against a second read in the same session with the browser cache bypassed, on Chadds and Cleremont. This is the most cross-session memory could ever save. |
| M1-c | The big-model question: on Chadds, a completed detailed read plus overview, then a scope covering the whole IFC link. Record the request size and whether it fails. Then time a repeat question by phase: store read, parse, frame, hash, place, answer. |
| M1-d | A return visit: whether the prepared scene is reused, its time, and browser memory after five scene switches on Chadds. |
| M1-e | Same frame: on each IFC-linked proof model, 8 to 16 exactly-faceted elements at the far corners of the link, comparing all six box faces between the IFC file and Revit's own placement. Record every deviation. Include a model whose site is far from the origin if the firm has one. |
| M1-f | The switch to the second system on Chadds draws almost nothing. Name the cause. |
| M1-g | Information only: on the two repeated-link models, the share of triangles in whole, unclipped, repeated elements; per firm IFC file, how many products have openings or booleans; per link, the element counts the picture shows against Revit's. |

Falsifier: every row has three samples on one quiet day at the exact SHA, with the raw receipts kept. A row that cannot be driven is stamped `UNPROVEN` with the reason. Observe `tools/space-proof`.

**P1 · The small ports (`port/small`).** Four changes that are still missing on main, one commit each:

- Read process memory once per element, not four times per face (`dotnet/Pe.Revit.Space/SceneBudget.cs`, called from `Ingest.cs`). Keep the per-face cancellation check, the start, end and peak in the receipt, and both triangle limits. No timer.
- Share one family-shape cache across a question's read, as the picture read already does (`dotnet/Pe.Revit.Space/Partition.cs`). The question read and the picture read must still produce byte-identical geometry (`SpaceSymbolGeometryProofTests`).
- One memory budget for the browser's decoded and prepared scenes (`ts/apps/web/src/scene/scene-cache.ts`). Delete the separate 32 MiB limit. Set the budget from M1-d's memory reading, not from a guess.
- Hash each staged piece of geometry once (`dotnet/Pe.Revit.Space/SpaceSnapshot.cs`, `ts/apps/host/src/local/space-staging.ts`, `ts/packages/host-core/src/space/geometry.ts`).

Falsifier: the workspace suite and repo guards pass; M1-a and M1-d re-driven on the six proof models show no step slower by 5%; the cold Revit read on Chadds and the return visit are reported before and after.

**A1 · Ask by reference (`ask/by-reference`).** After M1-c. M1-c may be reproduced on Linux from a saved read of a real model that is large enough; a made-up scene does not count. Today each question re-sends the whole scene to the resident helper, and a 32 MiB limit on that message is a wall near 40,000 elements. Send a scene once, identified by the content hash it already has, and let later questions name it; the helper asks for what it is missing. Touch `dotnet/Pe.Space/Replay.cs`, `SpaceReplayCache.cs`, `dotnet/Pe.Shared.RevitData/Space/ReplayContracts.cs`, `ts/packages/host-core/src/space/replay.ts`, `observations.ts` and `ts/apps/host/src/local/space-runner.ts`. No new format, no new index, no second protocol, and the helper never reads the Host's database.

Kept: the helper derives each identity from the bytes it receives; a removed capture still reports a gap; the Host still re-checks its stored copy before asking; memory is bounded by triangles, as today. If M1-c shows placing geometry dominates a repeat question, keep the placed scene per identity inside this slice's limit.

Falsifier: the M1-c question that failed returns an answer; on every proof model where main answers, the answer is identical; a repeat question is at least 5 times faster by M1-c's phase timing; killing the helper mid-conversation costs one extra round trip; killing the Host leaves no helper running. If M1-c cannot reproduce the failure and a repeat question is under one second, this slice is not built.

**I1 · A fresh direct IFC reader (`ifc/reader`).** Written from the start, against the firm's real files on Linux. It merges only after M1-e passes on at least three IFC-linked models. A reader of about 1,400 portable lines under `dotnet/Pe.Space/Ifc/` and about 120 on the Revit side:

- Read the file once: map it, index its records, and treat every record that references a shape as a product, so an unknown class is never dropped.
- Cover what the firm's files hold: face sets, shell-based surface models, faceted bodies, extrusions with arcs, half-space clipping, mapped items, the placement chain, SI and conversion-based units, and the product's identifier.
- Every product yields triangles or a named omission. A product with an opening or a general boolean is drawn uncut and flagged approximate.
- Per crop, scan the product boxes and tessellate the hits. Hand triangles per element to the shared pipeline.
- Position: fit nothing. Assume the IFC file and the Revit link share one frame, check it with M1-e's test on every link open to 0.003 ft per box face, and use native Revit geometry on any miss, on too few matches, or when the IFC file is newer than Revit's copy of it.

No bundled runtime, no new dependency, no new installer payload. Reviewed once by a non-author on a different provider.

Falsifier: on Chadds the 10 ft detailed step is at least 3 times faster than native on the same day; sampled vertices agree with native Revit within 0.003 ft on every IFC proof model that passes the frame check; a link moved after the check falls back to native and says so; the product count equals triangles plus named omissions on every firm file. If the detailed step is not 3 times faster, the reader does not land.

**F1 · The empty switch frame (`fix/switch-frame`).** After M1-f names the cause. One fix, proven red then green on the same picture step. If the cause does not fit the limit, queue the smallest option for the owner.

**N1 · The largest remaining wait (`next/largest-wait`).** After P1's re-drive. The root reads M1-a's phase table and takes the largest wait that one of these fixes addresses:

| If the measurement shows | Fix | Limit |
|---|---|---|
| Edge building is a large share of preparation and most context lies beyond the picture's reach | Build crease lines only for context within reach | 20 |
| A restart costs much more than a warm read (M1-b beyond noise) | Remember linked geometry in the Host's existing store, keyed by Revit build, extractor version, element version and open worksets; never serve a document with unsaved edits | 300, reviewed once by a non-author on a different provider |

Anything else the measurement shows goes to the owner queue with its number and is not built in this run.

**R1 · Pre-release 0.7.46 (`ship/prerelease`).** When every proof row is stamped and the Linux suite is green on the candidate: move main, build one installer candidate, drive the upgrade from 0.7.45 in Windows Sandbox, and draw one picture from the installed build on the desk. Run the two Sandbox rows the last run left: the installed-closure check and the live update offer from a 0.7.42 machine. Publish as a GitHub pre-release marked by hand, never as Latest, and confirm `v0.7.42` is still the latest release. If any proof row is `FALSIFIED`, main still moves for the slices that passed and no pre-release is published.

## Deletion criteria

| Retire at the owning cut | Evidence that must survive |
|---|---|
| P1 · The per-face memory reads, the separate prepared-scene limit, the second and third hash of each piece | Cancellation per face, the memory receipt, bounded browser memory |
| A1 · Re-sending the whole scene with every question | Identity derived from bytes, gaps for removed captures, identical answers |
| I1 · Nothing on main; the experiment's reader, its private format, index and query engine stay on its branch | Native Revit as the fallback and the authority for writes |

Record the last caller and the actual net production change per cut.

## Risk tier per surface

- **Critical** — where geometry sits (I1) and the published installer (R1). A non-author on a different provider reviews each once. I1 never serves geometry that failed its frame check.
- **High** — anything that remembers geometry (N1's second row) and the question path (A1). Stale or mismatched geometry is a defect a designer acts on.
- **Measured throughout** — production lines over `388afe070`; per proof model, the eight picture steps by phase; question time by phase.

## Decision log

- 2026-12-20 · Nothing from the overnight experiment is merged. Each mechanism is cleanroomed on today's main as its smallest version. A code read of each found the experiment's baseline was 507 commits stale: the resident helper, batched writes, link-once extraction and whole-element capture were already on main.
- 2026-12-20 · Parked with reasons: the compact wire format (its measured gain came from a test path that skipped our own preparation), the three-route proposer (no caller, false blocks in tight spaces), a second cross-session store (the earlier one measured 1.0 to 1.85 times and was deleted), the direct DWG reader (no code and no recorded pain).
- 2026-12-20 · IFC position: fit nothing. Revit's importer never rotates geometry and one firm model measured a shared frame within 0.00005 ft. A fitted shift can hide a rotation, so the check tests the shared frame and falls back.
- 2026-12-20 · Owner: opening cuts matter and come later, after the foundation is proven and the code is good.
- 2026-12-20 · Owner: updater and Sandbox proofs wait for the end of this run; coworker proofs wait about a week.
