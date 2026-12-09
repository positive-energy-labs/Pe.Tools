# Shell TLA+ suite

Run from `ts/` before implementing a slice with ordering or concurrency.

```sh
pnpm tla
pnpm tla check ShellReadings
pnpm tla check PlaceStore --mutants
pnpm tla check KernelComposition --json
```

The runner discovers configs in [models](models). It resolves imported SDK
contract modules from the restored `Pe.Revit.Sdk` package pinned in `global.json`.
Restore the SDK package before running the suite. Mutants use
`Model__Mutant_Bug.cfg` or `Model-mut-bug.cfg`. Both forms require a
`\* target: InvariantName` comment and deadlock checking enabled.

With no model names, the runner checks every default config, then every
mutant. With names, `--mutants` adds those models' mutants. Use `--json` for
one JSON object per config on stdout. The same rows append to
`PE_TLA_LOG`, or to the checkout's `.artifacts/tla-runs.jsonl` by default.
Raw TLC output and the per-run `mutant-lint.tsv` are in `.artifacts/tla-output/`.

`pnpm verify` skips this suite when its inputs (`ts/scripts/model-check-inputs.ts`)
already passed: locally when none differs from the merge-base with `origin/main`,
in CI only when the main check's cache records a pass for their content hash.
Pass `--model-checks` to force it; `candidate/` branches always run it.

The first run downloads the pinned Temurin JDK and TLC 2.19 to
`%LOCALAPPDATA%\Pe.Tools\tla-toolchain` on Windows and verifies their
SHA-256 digests. All worktrees share this cache. Set `PE_TLA_TOOLCHAIN`
to use another directory. Extraction uses the system's `tar`.
TLC's fingerprint-set RMI listener binds only to loopback.

CI uses the pinned Temurin JDK from `JAVA_HOME` when `PE_TLA_USE_JAVA_HOME=1`.

The default caps TLC at `PE_LOCAL_MAX_WORKERS` (live-sized by `reservation.py`, ceiling 24); set `PE_TLA_WORKERS` to override.
ViewLease is covered by a seeded epoch check in
[route-view-store.test.ts](../../packages/runtime/src/route-view-store.test.ts).

## Add a slice

1. Put `Model.tla` and `Model.cfg` in [models](models). Use a small
   finite scope that reaches the orderings the slice needs to distinguish.
2. Add `Model__Mutant_Bug.cfg` with a drift setting, the invariant it
   should violate, and the comment `\* target: InvariantName`. A named
   action invariant in `PROPERTIES` also works. The gate fails on a
   survivor, deadlock, checker error, or violation of a different rule.
   `REFUSED` fails the command when the target reads a changed switch,
   checks a constant expression, is rebound, or is absent from or fails
   on the default. Lint treats changed booleans, strings, model values,
   and named drift controls as switches.
   `SUSPECT` leaves the exit code unchanged. It flags a kill at depth 1 or
   2, a default under 25 distinct states, or a mutant that drops every
   other default check.
3. Run the model and its mutants, then write the slice code and replay
   the critical orderings against it. The shell ledger requires a cold
   false-green read and real-code trace hooks. [Ruling 2](../../../docs/features/shell/LEDGER.md)

## State budget and cold read

Every config has a budget of 20 million distinct states. Report an overrun with its
scope and last frontier. Look first for redundant state or independent
writers. Keep wider experimental scopes as `Model__Scope_Name.cfg` and
select them explicitly with `pnpm tla check Model__Scope_Name`.

Class each variable as real, derivable, or check-only. Name the model
values that can be permuted without changing behavior. Rerun at the same
scope with `SYMMETRY` and a `VIEW` that omits check-only state. Report the
before and after distinct counts and the drop. Check that the quotient
preserves enabled actions and the verdicts it claims, and run liveness
separately when a reduction would hide progress.

Set `PE_RUNTIME_TRACE` to `1` when launching the dev host to emit `pe-runtime-trace` JSON lines in its service log.

## Imported checks

- `PlaceStore` is the one store of a Place: the host row holds its fields, the address only names
  it (`?place=`), a link with fields opens or finds a Place, a move resets the old document's
  fields, a patch made on one document is refused once the Place moved, and acts during a Save As
  are held and then run. `PlaceStoreTwoWindows` checks two windows at a smaller scope.
- `TransitionAdmission` and `TransitionMonitor` retired with per-history-entry field memory: a
  field change is no history entry, and Back or Forward only changes which Place is shown.
- `ShellReadings` builds on the F6 Neon model's cut and act checks, with ordered atomic deltas,
  gap recovery, and the cold review's convergence property. Its native send reads Inventory only and
  checks the published and the live open fence; a pending Save As refuses acts and sends. Place
  acts and fields are `PlaceStore`'s. `TraceShellReadings` replays
  the capture that `PE_SHELL_TRACE=<file>` writes from `apps/host/tests/shell-state.test.ts`:
  `PE_TLA_LOG=<log> node tools/kernel-tla/models/TraceShellReadingsReplay.ts <file>`.
- `WorkCommit` checks the two Work seams a host crash splits: one Save As record moves every
  route's Work or none, and a Work command retires its consumed edit from the row's stored data
  after a crash, without re-running the executor, while Work stays editable during the Revit write.
  `TraceWorkCommit` replays the `work-move` and `work-retire` events that `PE_WORK_TRACE=<file>`
  appends from the `journal-recovery-continuation` and `work-lifetime` tests (one `pe.db` transaction
  per Save As move):
  `PE_TLA_LOG=<log> node tools/kernel-tla/models/TraceWorkCommitReplay.ts <file>`.
- `ShellReadingsColdChain` retired. [Save As preserves the same two-hop postimage](../../apps/host/tests/thread-readings.test.ts#L126) witnesses `ColdLineageAtomic`. `ShellReadings` retains the inherited laws.
- `Churn` retired. `TypeOK`, `PromotesAvailableCut`, `PromotesForever`, and `HostChurns` have no production counterpart. The web consumes [sequenced shell transfers](../../apps/web/src/host/resource-stream.ts#L607).

The experiment at `b919f122` records nine false-green trace-driver holes
in `ts/tools/kernel-tla/REPORT.md`. Use it when wiring each slice's traces:
restrict silent transitions, require provenance for host history and
identities, and confirm the invariants exercise reachable failure paths.
