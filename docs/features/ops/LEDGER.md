# ops ledger

## Decided
- 2026-12-22, `/ops` shows the raw JSON for each read and the complete journal receipt for each action. One inspector keeps every returned field visible without maintaining separate views for selected operations.
- 2026-12-22, the runner submits reads through `ops.read`. Mutations use semantic commands with Plan and Apply. Select the operation with `?op` and the receipt with `?actionId`.
- 2026-12-08, ADR 0067 Contract 5: the request is JSON in kit `CodeEditor`, not a generated field form. The op's C#-owned request schema lints it inline through Ajv and completes its keys and values; an `x-options` field completes from the `field-options` Reading of the target document. A fresh op seeds from its first example with schema defaults applied. `lib/schema-to-field-render` and `@pe/schema-core` are deleted.
- 2026-09-15, `/ops` consumes repo primitives and forks none. The five prior run rebuilds (`69c9c7f`, `ca31237`, `c7086fc`, `f79d5c9`, and the era-1 console) each made ops the proving ground for a new framework; that is the failure mode this ledger exists to stop.
- 2026-09-15, the runtime catalog stays live from `GET /ops` (`apps/host/src/ops-catalog.ts`). A Revit op cannot run without a session, so a form that needs a session costs nothing, and live cannot drift.

## Tried & rejected
- 2026-09-15, folding every `RouteAction.run` into an op key so `/ops` becomes the generic view of any route; rejected because routes own Work documents and are multi-step, ops are one call, and the fold removes the document-owned versus session seam.
- 2026-09-15, emitting request schema JSON from `host-typegen` so the form works offline; deferred, not needed while the only consumer runs against a session. Revisit when chat composes op calls offline.

## Owed
- Prove a bridge read end to end on an attached Revit session, including document-specific field options and the raw response.
- 2026-09-22, the test bar sweep deleted 1 SCAFFOLD test files with no surface replacement. Each behavior they asserted needs a surface test (CDP journey, MCP tool call, host HTTP) or a visible readout. Recover the assertions from git: `ops/ops`.
- `ReadingSpec` sees the page and Work but not the resolved target, so `workspace.tsx` reads the session-scoped catalogue with `useReading` beside the manifest instead of declaring it. Owned by the route substrate.
- Route chords for next and previous op, and pane-tier caret movement between form fields; `Mod+Enter` runs today.
- Declare `@pe/mcps` in `apps/web/package.json` or stop importing it by relative path; `ops/run.ts` is one of the importers.
- Field options have no value domain for levels, views and sheets, schedule names, model family type names, materials, fill patterns, text and dimension types, worksets, phases, design options, or units outside schedule formatting; each lands as one registered key (`ValueDomainKeys`) read through the `field-options` Reading.

- Resolve the diagnostics behind 1 guarded check suppression in dotnet/Pe.Revit.Global/Services/Aps/AddParameter.cs and ratchet the allowance down. [owed-20261119 tooling-3-044, 1 item]
- Move the remaining baselined filesystem mutations behind the store or writer that owns the destination, and reduce the per-file filesystem write allowance. The [guard baseline](../../../ts/tests/repo-guards/src/health.baseline.json) records the file allowances. [owed-20261119 ops-filesystem-writes, 3 items]
- Specify and check the wire representation for native long values above the JavaScript safe integer range. [owed-20261119 tooling-3-177, 1 item]
- Check generated request authoring against native constructor omissions so the one catalog default is not mistaken for all native fallback behavior. [owed-20261119 tooling-3-184, 1 item]
- Narrow the operation catalog digest to inputs that affect the catalog so storage-only edits stop creating regeneration and merge churn. [owed-20261119 tooling-3-245, 2 items]
- Decide whether operation help needs more than three examples per group based on the generated Chat help. [owed-20261119 routes-kernel-1-317, 1 item]
- Offer Stop only for actions the host can still stop, including in the unknown-action inspector. [owed-20261119 host-journal-1-325, 2 items]
- Replace 4 counted type assertions in ts/apps/host/tests/operation-script.test.ts with typed fixtures or a checked constructor and ratchet the allowance down. [owed-20261119 tooling-3-342, 1 item]
- Measure first-use cost of the generated operation catalog bundle and runtime schema conversion before deciding whether codegen should emit per-operation schemas. [owed-20261119 other-1-218, 1 item]
- Stop-after-native-dispatch (older than the run). UNPROVEN[cancellation after native dispatch was not exercised]. Drive Timeline Stop after native dispatch with independent readback. Queued Stop cancelled before dispatch and preserved the model. Evidence in `.artifacts/runs/product-decl-20261120/drive-90dbe51e/REPORT.md (Rooms Stop)`.
