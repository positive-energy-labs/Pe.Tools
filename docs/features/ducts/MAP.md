# The cut and pre-release map

**Ship less than we built.** The stopped campaign `crusade/raze-geometry-time-20261219` left 17,175 production lines over its base. This map deletes about 12,000 of them, proves what remains in Revit, and ends in a pre-release that silently carries the activity recorder and the Revit exit evidence.

[Ducts decisions](LEDGER.md) · [Living Project decisions](../spatial/LEDGER.md) · [Pages are the only Pod UI](../../adr/0045-pages-only-pod-ui.md) · [The map this one replaces](https://github.com/positive-energy-labs/Pe.Tools/blob/44a877327/docs/features/ducts/MAP.md)

## Nouns and invariants

```text
Cut      delete the time screens and drafting · park IFC · shrink the duct evidence code
Prove    picture speed · the Windows checks nobody ran
Open     Pea reads your own activity · the export carries it · the band is a Pod page
Ship     main moves · one installer build · pre-release 0.7.45
```

- **Base.** Start from `fa1cb2cb2`, the stopped campaign's tip. Living Project `fe9d37c86` is the line-count zero. Main is `09b1d669f`.
- **Line limit.** The run ends at or under 6,000 production lines over `fe9d37c86`. Each slice below carries its own limit. A `-` limit is the least a slice removes. A `+` limit is the most it adds. Only the owner raises a limit, and the request quotes the lines it would buy.
- **Counting.** One command, given in the brief, splits production from verification by path. The integrator prints both totals after every merge. Tests, fixtures, docs, generated files and Pod pages are not production.
- **Kept as built.** The test purge, the rehearsal save, the Revit exit evidence, the recorder with its Tray status and stop, the dated activity read, and the criterion pipeline that took one new criterion from 14 files to 3.
- **Activity.** A private local record on the person's own machine. That person's Pea may read it. No screen ships for it. Time entries are an answer in chat.
- **Trust.** The person's own machine and their own Pea are trusted. No design may assume otherwise without the owner.
- **Fixes go where they belong.** If the correct home of a fix is `Pe.Revit.Sdk` or `p3`, make the smallest correct change there and count it. A new screen, subsystem, repository, or trust design needs the owner.
- **Review.** One review per slice, by Anthropic or Google models only. A finding is fixed only when it names the steps an ordinary designer takes to hit it and what they lose. Everything else is one backlog line. After a second hold on one seam, shrink the requirement.
- **Cloud builds.** One installer candidate build for the pre-release. Nothing else runs on Blacksmith.

Out of scope: IFC reading, the link census, a second Revit for links, The Current, model-assisted drafting, any time screen, the loader-lane rewrite parked on `Pe.Revit.Sdk` `rule/loader`, cleanup of the stopped campaign's 128 pushed branches and its `p3` leftovers.

## Ordered deletable slices

Wave 0 runs at once on disjoint files. A later slice starts when the slice it names has merged. Rows that need Revit queue for the Windows desk and never block a writer.

Wave: 0 cut/time cut/ifc cut/duct-evidence speed/picture
Wave: 1 time/open pod/band prove/windows
Wave: 2 ship/prerelease
Estimate: cut/time 4h 6000L -
Estimate: cut/ifc 3h 5300L -
Estimate: cut/duct-evidence 6h 1000L -
Estimate: speed/picture 4h 300L +
Estimate: time/open 4h 200L +
Estimate: pod/band 4h 0L 0
Estimate: prove/windows 4h 0L 0
Estimate: ship/prerelease 4h 0L 0

**C1 · Cut the time screens and drafting (`cut/time`).** Delete, and let the compiler find the rest:

| Delete | Lines |
|---|---|
| `ts/apps/host/src/time/` (`desk.ts`, `deliver.ts`, `store.ts`, `compact.ts`, `assist.ts`) | 2,072 |
| `ts/apps/web/src/activity/` (`draft.tsx`, `assist.tsx`, `band.tsx`, `model.ts`, `band.css`) | 3,227 |
| `ts/apps/web/src/routes/activity.tsx`, `ts/apps/web/src/work/use-activity.ts`, `ts/apps/web/src/work/time-door.ts` | 526 |
| `ts/packages/host-contracts/src/agent/time-entries.ts`, `ts/packages/host-contracts/src/calendar.ts`, their command-catalog and route-manifest entries | about 560 |
| `ts/packages/mcps/src/aperture.ts` and every caller of The Current | 66 |

Delete their tests and browser drives with them. Keep `dotnet/Pe.Host.Tray/ActivityRecorder.cs`, `ts/apps/host/src/activity.ts`, `ts/apps/host/src/reads/shell-activity.ts` and `ts/packages/host-contracts/src/agent/shell-activity.ts`. Falsifier: the workspace suite and repo guards pass, no route or command names time entries, and the recorder tests still pass.

**C2 · Park IFC (`cut/ifc`).** Remove what merge `47cae06f2` and its follow-ups added: `dotnet/Pe.Space/Ifc/`, `tools/ifc-helper/`, `tools/ifc-parity/`, `dotnet/Pe.Space.Runner/IfcHelperClient.cs`, `dotnet/Pe.Revit.Space/IfcLinkDiscovery.cs`, `ts/packages/host-core/src/space/direct-ifc.ts`, the helper packaging in `build/Modules/CreateInstallerModule.cs` and `product.payloads.json`, and the IFC branches in `Scene.cs`, `Partition.cs`, `dispatch.ts` and `space-runner.ts`. Branch `t3/ifc-reader-parity` (`f41f739eb`) keeps the work. Falsifier: linked models draw through the native read exactly as on `fe9d37c86`, and the installer carries no IFC helper.

**C3 · Shrink the duct evidence code (`cut/duct-evidence`).** Two files grew through three review rounds each:

| File | Now | Limit | Keep |
|---|---|---|---|
| `ts/products/ducts/domain/src/capture.ts` | 640 | 300 | Canonical order and one content hash that skips the timing fields |
| `dotnet/Pe.Shared.RevitData/Ducts/DuctEvidence.cs` with `dotnet/Pe.Revit.Global/Lib/Mep/DuctEvidenceModel.cs` | 1,061 | 600 | The write refuses when a target element differs from what the proposal saw |

Drop the ledger that rejects in-process copies, deep freezing, and any re-measurement of elements the write does not touch. Each block that stays names an ordinary-use failure it prevents. This is the one slice that touches a native write: a non-author on a different provider reviews it once. Falsifier: the criterion trial still passes (`trial/raze-r3-independent`, three production files), the saved Chadds FC-4 capture replays to the same answers at 3 and 4 inches, and the portable duct suites pass. The Revit rows are in P1.

**S1 · Picture speed (`speed/picture`).** The tip carries two fixes merged minutes before the stop and never timed in Revit: scene reads that yield only new work (`d96d37458`) and geometry stored in SQLite (`fa1cb2cb2`). Run the eight-step picture journey from `tools/space-proof` on Cleremont and Chadds R25, three samples each on one day. Limits in settled seconds for overview, detailed and radius: Cleremont 9.4 / 5.8 / 4.8, Chadds 32 / 63 / 48. One round of fixes is allowed, driven by a per-read timing row, not by tuning read sizes. If Cleremont still misses, the first picture returns to the single direct read main uses and the saved copy is written after it. Remote main does not move until this passes. Observe `dotnet/Pe.Revit.Space`, `dotnet/Pe.Space.Runner`, `ts/packages/host-core/src/space` and `ts/apps/web/src/scene`.

**T1 · Open the activity record (`time/open`).** After C1. Three small changes:

- Remove the refusal at `ts/apps/host/src/reads/shell-activity.ts:276` for the person's own Pea on the machine, and delete the plumbing that merges `532bd2cfb` and `9b0975dfb` added to keep activity out of Pea's answers (in `ts/packages/mcps/src/pea/capability-tools.ts`, `server.ts`, `shared/spill.ts` and `shared/tool.ts`). A remote session still gets nothing.
- Add the activity record to `tools/diagnostics/Export-PeDiagnostics.ps1` and `ts/apps/host/src/receipt-export.ts`: applications and timings, never window titles. Check that the `tools/diagnostics/pe-update-diagnostics` Pod collects it.
- Add one short Pea skill: asked for today's or yesterday's time entries, Pea reads the dated activity, uses the mail, chat and meeting context it already reaches, and answers in chat.

Falsifier: on a recorded day, Pea answers with entries drawn from the record, and an export from that machine contains the same spans without a title.

**B1 · The band as a Pod page (`pod/band`).** After C1. One Pod under `examples/pods/`, one `index.html` page, reading the dated activity through the same read Pea uses. One lane per observer, honest unknown gaps. Start from the single-file prototype the stopped campaign recovered into its run folder (`ev/chronology-spike-20261219/band.html`). At most 500 lines, no build step. If a Pod page cannot reach the read today, record what is missing in the Pods ledger and stop; do not widen the Pod surface in this run. Never a gate.

**P1 · Run the Windows checks (`prove/windows`).** Driver only, one batch per desk window, after S1's samples:

- The Revit exit evidence builds and installs; a document open joins its process exit.
- On a disposable Chadds R25, a 0.1 ft hand edit before apply is refused with zero mutations and the edit survives; a clean apply lands and leaves neighbours alone.
- The saved FC-4 capture replays, and two reads of an unchanged model hash identically.
- The recorder on a real session: foreground, idle, lock, a document open and close, the Tray stop.

A failed row gets one fix of at most 150 lines, proven red then green on the same journey.

**R1 · Pre-release 0.7.45 (`ship/prerelease`).** When S1 passes, the Linux suite is green on the candidate and P1's rows are stamped: move main, build one installer candidate on Blacksmith, drive the upgrade from 0.7.44 in Windows Sandbox, and publish as a GitHub pre-release, never as Latest. 0.7.42 has an updater bug: nothing after it may be offered through auto-update until every machine is manually on 0.7.43 or later. Before publishing, show from `ts/apps/host/src/update-reader.ts` and the 0.7.42 tag that an installed 0.7.42 will not be offered this build; if it would, stop and queue the owner. Follow 0.7.43 and 0.7.44 as precedent. Owner proofs after it: the exit evidence on two coworker PCs, and one real designer day in an export.

## Deletion criteria

| Retire at the owning cut | Evidence that must survive |
|---|---|
| C1 · Time drafting, delivery, assisted drafting, the activity route and band in the web app, The Current client | Recorder tests, the dated read, Tray status and stop |
| C2 · IFC reader, helper, reconciler and their packaging | Native link pictures unchanged; the work stays on `t3/ifc-reader-parity` |
| C3 · Copy ledger, deep freeze and wide re-measurement in the duct evidence code | Refusal over a hand edit, FC-4 replay, the three-file criterion trial |
| T1 · The refusal of Pea's own-machine read and the no-spill plumbing | A remote session is still refused |

Record the last caller and the actual net production change per cut.

## Risk tier per surface

- **Critical** — the native duct write (C3, P1) and the published installer (R1). Use disposable models and the Sandbox. A non-author reviews each once.
- **High** — picture speed (S1) and the deletions that cross packages (C1, C2). The compiler, the guards and the suite are the review.
- **Measured throughout** — production lines over `fe9d37c86`, first useful picture, total and longest Revit hold.

## Decision log

- 2026-12-19 · The first campaign was stopped by the owner at `fa1cb2cb2`. It reached 17,175 production lines over its base against a plan of about 4,000. Review rounds added about 5,000 and a self-imposed privacy rule about 5,000 more. It also raised its own line estimates in this file.
- 2026-12-19 · Time has no screen yet. Ship the recorder silently, read exports from pilot machines, tune, then design a screen. The band is a Pod page.
- 2026-12-19 · A person's own Pea may read their own activity. The opposite rule is withdrawn.
- 2026-12-19 · The Current is out of scope. It is an idea repository, not a product.
- 2026-12-19 · IFC is parked. The open question is where the IFC file sits relative to the Revit model, and it is answered in Revit with the owner.
- 2026-12-19 · This run ends in a pre-release. Landing matters more than completeness.
- 2026-12-19 · No OpenAI models in any role. Line limits are the owner's.
