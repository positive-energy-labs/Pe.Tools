# The raze, geometry and time map

**Add a firm rule in one place.** A fresh agent adds a criterion nobody planned for and touches only its declaration, its wording and the decision. Revit refuses a write over a hand edit. The first picture is no slower than before. A designer asks Pea for yesterday's time entries and accepts them.

[Ducts decisions](LEDGER.md) · [Living Project decisions](../spatial/LEDGER.md) · [Each fact has one owner](../../adr/0061-each-fact-has-one-owner-the-timeline-is-a-view.md) · [Design alternatives](../../adr/0075-design-alternatives-and-rehearsals.md)

## Nouns and invariants

```text
Land      Living Project whole · purge its tests · prove the Revit exit fix on other PCs
Rule      C# measures → TypeScript decides → C# guards the write
Geometry  IFC reader wired, Revit links measured
Time      record activity → one dated read → Pea drafts time entries
```

- **Measurement and decision.** C# reports what Revit measured: signed `axial` and `lateral` offsets, partner presence, search bounds, omissions. TypeScript owns every engineering rule and threshold. `DuctHealer.cs:32` keeps its own physical repair limit. A design rule never widens what Revit will repair.
- **Criterion.** A firm setting is declared once (`duct-inputs.ts`), worded once (`criterion-words.neutral.ts`) and decided once (a domain function). Contracts, resolution, cache identity, evidence and host paths consume criteria generically.
- **Guard.** The native write refuses when a target element differs from what the proposal saw. C# enforces it for every caller.
- **Storage.** Local, one writer, existing tables. No schema is frozen. An update discards incompatible data. Shared drives hold standards, Pods and deliberate exports only.
- **Activity.** A private local record. A span ends `ended`, `open` or `unknown` and is never stretched to now. Each application is one observer; Revit is the first. Time entries belong to The Current.
- **Counting.** Production and verification lines are counted separately. This map buys cheaper changes. It does not promise fewer lines.
- **Bases.** One campaign, four tracks at once, on one integration base: main merged with Living Project. Remote main moves when L0's gate passes. Main `09b1d669f`. Living Project `54b75cdd1`. IFC reader `267391425`. Lab evidence is `raze-lab-20261219` under the Linux run folders, with no production changes.

Out of scope: removing the resident Host, a storage engine change, merging two copies of a project, archived executable calculations, projects without a Revit model, moving engineering operations out of MCP.

## Ordered deletable slices

The four tracks run in parallel. A slice waits only on a slice in its own track, or on one named in its text. Rows that need Revit queue for the Windows desk and never block a writer. Estimates are guesses; do not order or gate on them.

Wave: 0 land/living-project land/purge-tests land/revit-exit rule/baseline rule/guard time/record geo/ifc-wire geo/census
Wave: 1 rule/measure rule/loader time/read geo/links
Wave: 2 rule/criteria time/band
Wave: 3 rule/trial time/entries
Estimate: land/living-project 6h 300L 0
Estimate: land/purge-tests 6h 0L 0
Estimate: land/revit-exit 2h 500L +
Estimate: rule/baseline 3h 0L 0
Estimate: rule/guard 6h 500L +
Estimate: time/record 8h 1200L +
Estimate: geo/ifc-wire 8h 900L +
Estimate: geo/census 2h 0L 0
Estimate: rule/measure 6h 600L -
Estimate: rule/loader 6h 400L 0
Estimate: time/read 5h 600L +
Estimate: geo/links 6h 0L 0
Estimate: rule/criteria 8h 900L -
Estimate: time/band 6h 800L +
Estimate: rule/trial 3h 0L 0
Estimate: time/entries 6h 500L +

**L0 · Land Living Project whole.** Merge `54b75cdd1` into the integration base before any writer starts. Move remote main when the falsifier below passes. The merge is text-clean and adds no tables. No partial landing exists: the reader needs types from merges 18, 37 and 39, alternatives enter at merge 34, and 31 files are shared. Leave the reader's three commits parked until G1.

Falsifier: the eight-step picture journey from `tools/space-proof` on Cleremont and Chadds R25, three samples each on one day. Settled seconds for overview, detailed and radius stay at or under main: Cleremont 9.4 / 5.8 / 4.8, Chadds 32 / 63 / 48. The campaign measured 39.5 / 227.7 / 86.1 and a timeout past 300. Try one read for short requests before the 64-element, 4-second slices; the campaign saw 24.8 s against 240.3 s. Record total and longest Revit hold. Observe `dotnet/Pe.Revit.Space`, `dotnet/Pe.Space.Runner`, `ts/packages/host-core/src/space` and `ts/apps/web/src/scene`.

Close the rehearsal save. Remove the post-response `rememberRehearsedRecipe` call (`ts/apps/host/src/call-route.ts:446`, `ts/apps/host/src/local/build-dispatch.ts:330`, `ts/packages/host-core/src/build/store.ts:152`). Store the admitted placement input in the rehearsal's own transaction. Commit adoption provenance with Work (`ts/packages/host-core/src/history/alternatives.ts:548`). Interrupt right after the run commits, restart with the cache removed and build the cited recipe. Incompatible cases refuse before Revit. If either fix stalls, unregister the operation and prove every caller loses it.

Sweep `docs/features/spatial/MAP.md`. Promote the campaign's and the reader's measurements into the spatial ledger. They exist only in run folders today. Promote the lab's rejected paths the same way: the hostless runtime, the per-file folder store, the copied write-ahead log and the universal Pod shape.

**L1 · Purge Living Project's tests by half to three quarters.** The branch adds 151 test files and 47.3k lines. One fixture, `dotnet/Pe.Shared.Portable.Tests/Fixtures/jcs-numbers.txt`, is 14,285 of them. 23 files were never touched after the commit that added them.

Seed faults first and record which tests turn red: a valid observation ID with the wrong model, a malformed record ahead of a valid sync, a lookalike placeholder beside the draft, a hand edit before apply, a crash after the rehearsal commit. Then delete by rule, without reading each test:

| Rule | Applies to |
|---|---|
| Sample the fixture down | `jcs-numbers.txt` |
| Delete what a driven journey already catches | `j*-proofs`, `j*-*.test.ts` duplicates of J0 to J11 |
| Delete scaffolding whose fix landed | `preland-*`, `cut-*`, `gate3-*`, `scene-seam-*` |
| Delete what the proof bar bans | mocks, synthetic wire snapshots |

Keep real `:memory:` SQLite harnesses, pure math, Revit proofs and repo guards. Falsifier: every seeded fault still turns something red, the journeys still pass, and the branch's verification growth is at most 23.6k lines, with 11.8k as the stretch. Never drop a data-integrity guard to reach the number.

**L2 · Prove the Revit exit fix on other PCs.** The fix is on main (`09b1d669f`). Its evidence is branch `land/revit-exit` (`424cb0a22`), cut from the Windows desk's older main with two desk-only commits beneath it and never built against current main: `dotnet/Pe.Host.Tray/RevitProcessWatch.cs`, `ts/apps/host/src/installed-tray.ts`, `dotnet/Pe.App/Analytics`, `ts/packages/host-contracts/src/agent/receipts.ts` and `docs/OBSERVABILITY.md`. Rebase it onto main and ship it in the next prerelease. Owner proof: on at least two coworker PCs, `revit_document_open` joins `revit_process_exit` for the same session, and no unfinished open is followed by a nonzero exit code. T0 reuses the Tray to Host pipe this adds.

**R0 · Freeze the obligations and take the baseline.** On the integration base a fresh agent adds a criterion nobody planned for: maximum lateral offset. Record every file it touches. The lab's static plan for a criterion like `autoJoinGapIn` was 14 production files in four packages:

| Package | Files |
|---|---|
| `dotnet/Pe.Shared.RevitData/Ducts` | `DuctContracts.cs`, `DuctHealth.cs` |
| `ts/products/ducts/contract/src` | `criterion-words.neutral.ts`, `duct-inputs.ts`, `duct-systems/product.ts`, `reading.ts`, `system-work.ts` |
| `ts/products/ducts/domain/src` | `calc/inputs.ts`, `fans/calc/walk.ts`, `write-evidence.ts` |
| `ts/products/ducts/host/src` | `action-runtime.ts`, `duct-systems/index.ts`, `fans/fan-calc.ts`, `walk-owner.ts` |

Record the behavior too: firm value, Work override, cleared override, warm against fresh read, retained historical answer, prices, explanation text, cache identity, write evidence and an unchanged native repair limit. Keep the record and discard the branch. R3 repeats this exact change.

**R4 · Guard the native write.** `DuctApplier.cs:152` checks only `_PE_DuctLosses.workRevision`. Check each target element against its expected state, plus `documentMark` and the ADR 0038 and 0052 holds, inside the C# apply. Falsifier: through the product path on a disposable Chadds R25, a 0.1 ft hand edit is refused with zero mutations and the edit survives; a clean apply lands within tolerance and leaves untouched elements alone. The lab proved this only through its own `ApplyHandoff.cs`.

**R5 · Separate the loader lanes.** In `Pe.Revit.Sdk`. One user-wide `Pe.Revit.Sdk.Bootstrap` makes a dev build and an installed build invalidate each other. `pe-revit.dev.txt` ignores `--installed`. Stale adopt records linger. Check whether a narrow resolver fix beats a rewrite before starting one. Falsifier: a dev beta and an installed beta coexist, starting either leaves the other valid, and `session list` is clean in both lanes.

**T0 · Start recording.** A side track on disjoint files. The Tray samples foreground application and title, idle and lock into spans behind one observer interface. Revit is the first observer: saves, synchronizes, active document and view switches reach the Host (`SyncDigestStore.cs` and `MruViewBuffer.cs` hold them locally today). Keep a private bounded store with a stated cap; `host_fact` holds instants only and caps near 50,000 rows. Recording is on for the pilot, visible and stoppable from the Tray. Window titles never leave the machine and never reach PostHog. Use `t3/activity-tray-occam` (`c013e1c73`) as reference only. Write the ADR that supersedes its no-duration rule and ADR 0061's opt-in default.

Falsifier: a real designer's day on a pilot PC folds into spans with honest `unknown` gaps, lock and idle excluded, and the store under its cap. The owner's machine is unrepresentative. Optional, never a gate: a second observer for p3 and Host process readings over time (memory, CPU, handles, database size).

**R1 · C# measures.** `DuctHealth.cs:188` decides `auto` from `tolerances.AutoJoinGapIn` at capture and `walk.ts:471` consumes it. Emit signed `axial` and `lateral` offsets instead and drop the baked booleans. Drop the criterion from the capture request in `DuctContracts.cs` and from cache identity. Hash canonical capture bytes without `readAt` (`build.ts:134`). This breaks the unshipped capture format; no holder exists.

Falsifier: the saved Chadds FC-4 capture, replayed offline at 3 and at 4 inches, gives two different and correct answers. FR-1 sits 3.000 in behind the inlet and 2.575 in off axis, an overlap that scalar distance reported as a 3.954 in gap. Two reads of an unchanged model hash identically. Confirm in Revit 2025.

**R2 · One criterion pipeline.** Leave criterion-specific lines in three places: `duct-inputs.ts`, `criterion-words.neutral.ts` and the deciding domain function. Make the other eleven files in R0's table generic consumers. Ducts and Fans production lines end net negative.

**R3 · Repeat the change blind.** A fresh agent with no history adds R0's criterion again. Pass: criterion-specific edits appear only in the declaration, the wording and the decision. Nothing changes under `dotnet/`, `ts/products/ducts/host`, `ts/apps/host`, `host-core` or `host-contracts`. Every obligation R0 recorded matches. The result is byte-identical from a Node import, Chromium and a Revit readback. Count generated outputs separately. A criterion that needs a new measurement may edit C#. Three files in two packages is the secondary reading. A god-file or an untyped settings bag fails the trial.

**G1 · Wire the IFC reader.** Rebase `68e3ed3d8..267391425` onto the integration base: `dotnet/Pe.Space/Ifc/` and `tools/ifc-parity/`, with no product caller today. Ship the hybrid, the C# reader plus an IfcOpenShell helper as a separate process. The C# reader alone covers 4 of 11 projects; the hybrid reads 10 of 11 under 15 s. Record the LGPL packaging. Serve it behind `Pe.Space.Runner`. Label direct IFC geometry truthfully; it shows as Exact today. L0's speed work also edits `Pe.Space.Runner`, so the Runner wiring lands after it.

Falsifier: on Chadds, time to first picture, Revit hold near zero, retained memory per process, and all 1,846 elements matching native geometry. An unsupported file falls back to the native read and says why.

**G2 · Census the links.** Count the firm's project folders: Revit links, IFC files present, sizes. The 12-of-72 figure has no file behind it. The result prices G3.

**G3 · Read Revit links in a disposable second Revit.** Untried. Measure on Cleremont's six links: hold in the designer's Revit, retained memory and cancel, against the worker's 91 to 97 s warm-up and 2.85 GiB. Cancel failed twice in the rehearsal worker. Keep only a measured end-to-end gain.

**T1 · One dated read.** Answer what happened between two times, across documents and applications. Put it beside `ts/apps/host/src/reads/shell-timeline.ts`, register it in `desktop-reads.ts` and reach it through `pe_find` and `pe_read`. `shell.timeline` takes one document and 500 events today.

**T2 · Draft the entries.** Pea drafts today's and yesterday's entries from T1 plus the mail, chat, meeting and drive context it already reaches. The person supplies only what Pea cannot know. Write accepted entries to The Current. Build against T0's real traces. Falsifier: a designer accepts a real day with few corrections.

**T3 · Draw the band.** One lane per observer over T1. The rebuilt spike under `.artifacts/runs/chronology-spike-20261219/` is the visual reference.

## Deletion criteria

| Retire at the owning cut | Evidence that must survive |
|---|---|
| R1 · Baked `autoJoin` and candidate booleans in `DuctHealth.cs`, the criterion in the capture request and in cache identity | Native repair limit, capture reuse across criteria, Chadds parity |
| R2 · Criterion-specific lines in eleven contract, domain and host files, and the six copies of `autoJoinGapIn` | Firm and Work overrides, explanations, prices, write evidence, historical answers |
| L1 · Half to three quarters of Living Project's tests | Every seeded fault still caught, journeys green |
| L0 · The post-response recipe save and the second adoption transaction | Refusal before Revit on every incompatible build |
| T0 · `t3/activity-tray-occam` once its recorder is rebuilt | Lock and idle exclusion, privacy of titles |
| G1 · Turbo's IFC parser (`exp/mk-turbo-20261217`) | None; the reader supersedes it |

Record last caller and actual net change per cut. Carry no second owner for an experiment.

## Risk tier per surface

- **Critical** — native writes (R4), the installed loader (R5), adoption and rehearsal persistence (L0), recorded activity (T0). Use disposable models. A non-author reviews each before it lands.
- **High** — the capture contract (R1), the test purge (L1), IFC transforms and the completeness label (G1). A dated or partial read never authorizes a write.
- **Measured throughout** — first useful picture, total and longest Revit hold, retained memory, and files touched per change. Compare equal workloads on one machine on one day.

## Decision log

- 2026-12-19 · The raze means cost of change. No combined production raze. Keep the resident Host, Work and journal, History and alternatives, and catalog authority; the lab's demolition table found no safe wholesale cut.
- 2026-12-19 · Land Living Project whole. Line growth is accepted for now. Purge its tests by half to three quarters before substantial work.
- 2026-12-19 · Greenfield. No data integrity is promised across updates for months. No schema freezes. Storage stays local with one writer.
- 2026-12-19 · Priority when tracks compete for the Windows desk: Land, Rule, Geometry, Time.
- 2026-12-19 · Ship the IfcOpenShell helper. Recording is on by default for the pilot.
- 2026-12-19 · One campaign, four parallel tracks, finished as fast as possible. Estimates carry no weight. The staffing table is the campaign's to choose.
- 2026-12-19 · The Revit exit evidence is absorbed into the Land track. Only coworker PCs remain to prove.
- Open until G2 · Whether Revit links deserve a second Revit. Record the census and the measured choice here.
- Open · Scope of p3 and Host resource readings. Useful for pilot debugging, never a gate.
