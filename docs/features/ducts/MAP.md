# The cut and pre-release map

**Ship less than we built.** The stopped campaign `crusade/raze-geometry-time-20261219` left about 17,200 production lines over its base. This map deletes about 12,000 of them, proves what remains in Revit, and ends in a pre-release that silently carries the activity recorder and the Revit exit evidence.

[Ducts decisions](LEDGER.md) · [Living Project decisions](../spatial/LEDGER.md) · [Private local activity](../../adr/0076-private-local-activity.md) · [Pages are the only Pod UI](../../adr/0045-pages-only-pod-ui.md) · [The map this one replaces](https://github.com/positive-energy-labs/Pe.Tools/blob/44a877327/docs/features/ducts/MAP.md)

## Nouns and invariants

```text
Cut      delete the time screens and drafting · park IFC · shrink the duct evidence code
Prove    picture speed · the Windows checks nobody ran
Open     Pea reads your own activity · the export carries it · the band is a Pod page
Ship     main moves · one installer build · pre-release 0.7.45
```

- **Base.** Start from `fa1cb2cb2`, the stopped campaign's tip. Living Project `fe9d37c86` is the line-count zero. Main is `09b1d669f`. The stopped campaign's branch stays on origin untouched; it is the archive of everything this map cuts.
- **Line limit.** The run ends at or under 6,000 production lines over `fe9d37c86`. That total and each slice's `Estimate` line are limits, not guesses. A `-` number is the least a slice removes. A `+` number is the most it adds. Only the owner raises one, and the request quotes the lines it would buy. Per-file numbers in the slice text are targets.
- **Counting.** Production is every line under `dotnet/`, `ts/`, `build/` and `tools/` that ships or runs in the product. Tests, fixtures, proofs, docs, generated files, Pod pages, `tools/ifc-parity` and `tools/release-sandbox` are verification. The brief carries the one command that applies this by path. The integrator prints both totals after every merge.
- **Kept as built.** The test purge, the rehearsal save, the Revit exit evidence, the recorder with its Tray status and stop, the dated activity read, and the criterion pipeline that took one new criterion from 14 files to 3.
- **Activity.** A private local record on the person's own machine. That person's Pea may read all of it, titles included. No screen ships for it. Time entries are an answer in chat. Titles never reach PostHog. The export carries the full record, titles included, with nothing stripped, hashed, shortened or anonymized.
- **Trust.** Any caller the Host already admits as its own Pea is trusted with the record. Write no code that tries to prove who started a turn.
- **Fixes go where they belong.** If the correct home of a fix is `Pe.Revit.Sdk` or `p3`, make the smallest correct change there and count it. A new screen, subsystem, repository, storage format or trust design needs the owner.
- **Review.** One review per slice, by Anthropic or Google models only. A finding is fixed only when it names the steps an ordinary designer takes to hit it and what they lose. Everything else is one backlog line. After a second hold on one seam, shrink the requirement.
- **Cloud builds.** One installer candidate build for the pre-release. Nothing else runs on Blacksmith.

Out of scope: IFC reading, the link census, a second Revit for links, The Current, model-assisted drafting, any time screen, the loader-lane rewrite parked on `Pe.Revit.Sdk` `rule/loader`, cleanup of the stopped campaign's pushed branches and its `p3` leftovers.

## Ordered deletable slices

Wave 0 is three deletions on disjoint packages. A later slice starts when the slice it names has merged. Rows that need Revit queue for the Windows desk and never block a writer. While wave 0 runs, the driver takes one timing sample of the uncut tip; it is information, not the gate.

Wave: 0 cut/time cut/ifc cut/duct-evidence
Wave: 1 speed/picture time/open pod/band prove/windows
Wave: 2 ship/prerelease
Estimate: cut/time 4h 6000L -
Estimate: cut/ifc 8h 5300L -
Estimate: cut/duct-evidence 6h 700L -
Estimate: speed/picture 4h 300L +
Estimate: time/open 4h 200L +
Estimate: pod/band 4h 0L 0
Estimate: prove/windows 4h 300L +
Estimate: ship/prerelease 4h 0L 0

**C1 · Cut the time screens and drafting (`cut/time`).** Delete, and let the compiler find the rest:

| Delete | Lines |
|---|---|
| `ts/apps/host/src/time/` (`desk.ts`, `deliver.ts`, `store.ts`, `compact.ts`, `assist.ts`) | 2,072 |
| `ts/apps/web/src/activity/` (`draft.tsx`, `assist.tsx`, `band.tsx`, `model.ts`, `band.css`) | 3,227 |
| `ts/apps/web/src/routes/activity.tsx`, `ts/apps/web/src/work/use-activity.ts`, `ts/apps/web/src/work/time-door.ts` | 526 |
| `ts/packages/host-contracts/src/agent/time-entries.ts`, `ts/packages/host-contracts/src/calendar.ts`, their command-catalog and route-manifest entries | about 560 |
| `ts/packages/mcps/src/aperture.ts` and its callers under `time/` and `activity/` | 66 |

Delete their tests and browser drives with them. Keep the Aperture gateway that predates the campaign (`ts/apps/host/src/aperture-gateway.ts`, `ts/packages/host-contracts/src/aperture.ts`, `ts/apps/web/src/frame/aperture-card.tsx`); Pea reaches mail and meetings through it. Keep `dotnet/Pe.Host.Tray/ActivityRecorder.cs`, `ts/apps/host/src/activity.ts`, `ts/apps/host/src/reads/shell-activity.ts` and `ts/packages/host-contracts/src/agent/shell-activity.ts`; none of them imports what is deleted. Falsifier: the workspace suite and repo guards pass, no route or command names time entries, and the recorder tests still pass.

**C2 · Park IFC (`cut/ifc`).** Remove everything merges `47cae06f2` and `a72036ac2` added, across their roughly 45 non-test files: `dotnet/Pe.Space/Ifc/`, `tools/ifc-helper/`, `tools/ifc-parity/`, `dotnet/Pe.Space.Runner/IfcHelperClient.cs`, `dotnet/Pe.Revit.Space/IfcLinkDiscovery.cs`, `ts/packages/host-core/src/space/direct-ifc.ts`, the helper packaging and its notice in `build/Modules/CreateInstallerModule.cs`, `product.payloads.json` and `THIRD-PARTY-NOTICES.md`, and the IFC branches in the scene, replay and contract files. Also remove the IFC types the later speed merge `d96d37458` carried into `dotnet/Pe.Revit.Space/SceneAcquisition.cs`, `Scene.cs`, `dispatch.ts` and `ts/apps/web/src/scene/psc1.ts`, without changing how that merge reads native geometry. The work stays on `origin/crusade/raze-geometry-time-20261219` and `origin/t3/direct-ifc-reader`. Falsifier: linked models draw through the native read, the portable and Host suites pass, and the installer carries no IFC helper and no notice for one.

**C3 · Shrink the duct evidence code (`cut/duct-evidence`).** Two places grew through three review rounds each:

| File | Now | Target | Keep |
|---|---|---|---|
| `ts/products/ducts/domain/src/capture.ts` | 645 | 400 | Canonical order and one content hash that skips the timing fields |
| `dotnet/Pe.Shared.RevitData/Ducts/DuctEvidence.cs` with `dotnet/Pe.Revit.Global/Lib/Mep/DuctEvidenceModel.cs` | 1,061 | 600 | The write refuses when a target element differs from what the proposal saw |

Drop the ledger that rejects in-process copies, deep freezing, and any re-measurement of elements the write does not touch. Update the eight production callers of `requireCapture` and `captureDigestOf` and the freeze assertions in tests. The copy ledger and the freeze are not data-integrity guards; the refusal over a hand edit is the only guard here, and it stays. Each block that remains names an ordinary-use failure it prevents. This is the one slice that touches a native write: a non-author on a different provider reviews it once.

Falsifier: the saved Chadds FC-4 capture replays to the same answers at 3 and 4 inches, the portable duct suites pass, and the blind criterion trial still needs only three production files. Check the trial by applying `00ad0f740` from `origin/trial/raze-r3-independent` in a throwaway worktree. Never merge it. The Revit rows are in P1.

**S1 · Picture speed (`speed/picture`).** After C2. The tip carries two fixes merged minutes before the stop and never timed in Revit: scene reads that yield only new work (`d96d37458`) and geometry stored in SQLite (`fa1cb2cb2`). Run the eight-step picture journey from `tools/space-proof` on Cleremont and Chadds R25, three samples each on one day. Limits in settled seconds for overview, detailed and radius: Cleremont 9.4 / 5.8 / 4.8, Chadds 32 / 63 / 48. One round of fixes is allowed, driven by a per-read timing row, not by tuning read sizes. If Cleremont still misses, the first picture returns to the single direct read main uses. Build no new save path for that fallback; record what Living Project loses and queue it for the owner. Remote main does not move until this passes. Observe `dotnet/Pe.Revit.Space`, `dotnet/Pe.Space.Runner`, `ts/packages/host-core/src/space` and `ts/apps/web/src/scene`.

**T1 · Open the activity record (`time/open`).** After C1. Three small changes:

- Admit the Host's own Pea to the activity read. Today `ts/apps/host/src/reads/shell-activity.ts:276` refuses it and `ts/apps/host/src/mcp-route.ts:99` drops the flag it checks. Then revert what merges `532bd2cfb` and `9b0975dfb` added to keep activity out of Pea's answers: in `ts/packages/mcps/src/pea/capability-tools.ts`, `ts/packages/mcps/src/server.ts`, `ts/packages/mcps/src/shared/spill.ts`, `ts/packages/mcps/src/shared/tool.ts`, and the `mcpOutput` rule at `ts/packages/host-contracts/src/agent/shell-activity.ts:128` with whatever enforces it. Keep the read registered. Amend ADR 0076 to say Pea reads the record, titles included, and the export carries it whole.
- Write the full record, applications, window titles and timings, unfiltered, into the export the Host already produces (`ts/apps/host/src/receipt-export.ts`), so the diagnostics collection used today picks it up as a file. Add no database reader to the PowerShell export and no new Pod. If today's collection cannot carry it without new machinery, queue the smallest option for the owner.
- Add one short Pea skill: asked for today's or yesterday's time entries, Pea reads the dated activity, uses the mail, chat and meeting context it already reaches, and answers in chat.

Falsifier: on a recorded day, Pea answers with entries drawn from the record, and an export from that machine contains the same spans with their titles.

**B1 · The band as a Pod page (`pod/band`).** After C1. One Pod under `examples/pods/`, one `index.html` page, reading the dated activity through the same read Pea uses. One lane per observer, honest unknown gaps. Start from the single-file prototype whose path is in the brief. At most 500 lines, no build step, no recorded data committed. If a Pod page cannot reach the read today, record what is missing in the Pods ledger and stop; do not widen the Pod surface in this run. Never a gate.

**P1 · Run the Windows checks (`prove/windows`).** After C1 and C3. Driver only, one batch per desk window:

- The Revit exit evidence builds and installs; a document open joins its process exit.
- On a disposable Chadds R25, a 0.1 ft hand edit before apply is refused with zero mutations and the edit survives; a clean apply lands and leaves neighbours alone.
- The saved FC-4 capture replays, and two reads of an unchanged model hash identically.
- The recorder on a real session: foreground, idle, lock, a document open and close, the Tray stop.

A failed row gets one fix, proven red then green on the same journey. All fixes together stay inside this slice's limit.

**R1 · Pre-release 0.7.45 (`ship/prerelease`).** When S1 passes, the Linux suite is green on the candidate and P1's rows are stamped: move main, build one installer candidate on Blacksmith, and drive the upgrade from 0.7.44 in Windows Sandbox. Main is 154 commits past 0.7.44 and adds the Space runner payload, so the installed build also draws one picture in Revit 2025 on the desk.

Publish as a GitHub pre-release, never as Latest. 0.7.42 has an updater bug: nothing after it may be offered through auto-update until every machine is manually on 0.7.43 or later. The offer is decided in `Pe.Revit.Sdk` `source/Pe.Revit.Cli/UpdateCommand.cs:469`, which reads the repository's latest release; 0.7.42 pins `pe.revit.cli` `0.1.0-beta.244`. The build marks a pre-release only when the version has a suffix (`build/Modules/ResolveVersioningModule.cs:59`), so 0.7.45 must be marked by hand, as 0.7.43 and 0.7.44 were. Before publishing, read that file at beta.244 and confirm a pre-release is never offered. After publishing, confirm `v0.7.42` is still the latest release. If either check fails, stop and queue the owner. Owner proofs after it: the exit evidence on two coworker PCs, and one real designer day in an export.

## Deletion criteria

| Retire at the owning cut | Evidence that must survive |
|---|---|
| C1 · Time drafting, delivery, assisted drafting, the activity route and band in the web app, the campaign's client for The Current | Recorder tests, the dated read, Tray status and stop, the Aperture gateway |
| C2 · IFC reader, helper, reconciler and their packaging | Native link pictures; the work stays on the stopped campaign's branch |
| C3 · Copy ledger, deep freeze and wide re-measurement in the duct evidence code | Refusal over a hand edit, FC-4 replay, the three-file criterion trial |
| T1 · The refusal of Pea's read and the plumbing that hid activity from Pea | Titles stay out of PostHog; the export carries the full record |

Record the last caller and the actual net production change per cut.

## Risk tier per surface

- **Critical** — the native duct write (C3, P1) and the published installer (R1). Use disposable models and the Sandbox. A non-author reviews each once.
- **High** — picture speed (S1) and the deletions that cross packages (C1, C2). The compiler, the guards and the suite are the review.
- **Measured throughout** — production lines over `fe9d37c86`, first useful picture, total and longest Revit hold.

## Decision log

- 2026-12-19 · The first campaign was stopped by the owner at `fa1cb2cb2`. It reached about 17,200 production lines over its base against a plan of about 4,000. Review rounds added about 5,000 and a self-imposed privacy rule about 5,000 more. It also raised its own line estimates in this file.
- 2026-12-19 · Time has no screen yet. Ship the recorder silently, read exports from pilot machines, tune, then design a screen. The band is a Pod page.
- 2026-12-19 · A person's own Pea may read their own activity. The opposite rule is withdrawn, and ADR 0076 is amended.
- 2026-12-19 · The Current is out of scope. It is an idea repository, not a product.
- 2026-12-19 · IFC is parked. The open question is where the IFC file sits relative to the Revit model, and it is answered in Revit with the owner.
- 2026-12-19 · This run ends in a pre-release. Landing matters more than completeness.
- 2026-12-19 · No OpenAI models in any role. Line limits are the owner's.
- 2026-12-19 · The export carries the full activity record, titles included, unfiltered; pilot users consented to full monitoring while the feature stabilizes. Titles still never reach PostHog.
