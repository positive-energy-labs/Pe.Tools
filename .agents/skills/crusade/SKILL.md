---
name: crusade
description: Run an autonomous multi-role campaign or closed-loop wave run across many agents. Trigger on "crusade", "control", "campaign", "run the waves", "drive the agents", "overnight", "run this while I sleep", "set a loop on", or "goal loop". Use `delegate` for normal interactive delegation.
argument-hint: "Which map/plant, which standing roles or sensor, and what limits hold?"
scope: general
---
# Crusade

Shared operating protocol for autonomous multi-role runs and closed-loop campaigns. Every standing role has its own charter (`root`, `implementor`, `integrator`, `driver`, `purger`); this file holds the rules they share so nothing is duplicated across charters.

## Core invariants

- **Wait on the owner at 3 points only:** (1) stance table + plan/declaration at start, (2) irreversible acts (data loss, security, destructive state), and (3) proofs only the owner can make at the end. Everywhere else, log the question + default in `OWNER-QUEUE.md` and keep moving.
- **No owner-refusal false positives:** A tool error saying the user declined, with no owner stop message in the thread, is a mid-call delivery fault—verify no owner message arrived, retry once, and carry on. (Actual machine admission holds, product refusals, and withheld permissions are real refusals.)
- **Only the owner changes gates, rules, wakes, or a map ceiling** (recorded verbatim from an owner message in the run's rules file). A brief may narrow scope, files, or limits, never raise a ceiling or alter a charter's gates without a quoted owner ruling. No shadow super-root or non-owner agent thread may override gates, invent ad-hoc `RULES.md` micro-landing bypasses, or restore voided `ROWS.md` stamps in chat; `ROWS.md` counts come strictly from real recorded runs at a resolvable git SHA, and `main` moves only on verified owner authorization or the verified end gate.
- **One crusade owns `main` at a time.** Never run multiple roots pushing overlapping folders to shared `main` (that guarantees a proof-voiding cascade); concurrent runs are allowed only when their touched folders are strictly disjoint.
- **Hand over standing roles before context rots.** Standing roles (`root`, `driver`, `integrator`) hand over cleanly to a fresh thread via disk state before context rots (`>300k` tokens or `>300` turns), and verify the target thread exists (`t3_thread_read`) before writing its ID into `HANDOVER.md`.
- **Files carry state; messages only wake.** Findings go in `BACKLOG.md`, proofs in `ROWS.md`, owner items in `OWNER-QUEUE.md`, partner progress in `last-read/<role>.sha` and `<role>.md`. Children message parents only on completion or blockage—never progress pings.
- **No inline directory deletes.** Always remove worktrees or scratch trees through the repo's safe cleanup tool (never inline `Remove-Item` or `rm -rf`).
- **One integrity hold rule.** Suspected data loss, consent error, wrong-document mutation, or broken downstream contract pauses only the affected operation and any `main` move that would ship it. Notify `root` and `integrator` with operation + SHA; `root` assigns a non-author check to lift or confirm. Independent work continues.

## Run directory & shared artifacts

Passed by absolute path in every brief (see `## This repo` for location):
- `base.sha` — frozen plan SHA (anchor for `pulse.py` and `cycle.py`)
- `OWNER-QUEUE.md` — standalone owner items (`decision`, `default taken`, `cost of waiting`, `time to answer`)
- `BACKLOG.md` — one line per fault: `- [open|fixing|fixed|owed?|owed] <id> <role> <sha> <path:line or row>: <what was seen + evidence>`
- `ROWS.md` — two headings read by `cycle.py` / `cadence.py` (every stamp names `PROVEN|FALSIFIED|UNPROVEN`, lane, exact SHA, command/journey, and observed result):
  - `## Test rows` — slice falsifiers backed by automated tests; stamped by `integrator`'s suite, never driven.
  - `## Journey rows` — critical user journeys driven by `driver` at an exact SHA; names its own route folders. A later tip carries the stamp unless its diff touches those folders (tests, fixtures, docs, and generated files never void a journey row).
- `cycle/<n>.md`, `wave/<n>.md`, `integrator.md`, `purger.md`, `HANDOVER.md`, `last-read/<role>.sha`, `wake.id`

## Waves, writers, and landing

- **Stance table at launch:** Before launching partners, `root` gets owner approval for a table of only the exceptions to "own provider" (`delegate`), with a reason for each. `purger` reviews, so `AGENTS.md` sets its provider.
- **Map lines:** `Wave: <n> <branches>`, `Wave-Status: <n> ACTIVE|CLOSED`, `Ceiling: <±lines>L` (immutable launch net-production cap; only the owner raises it), and `Estimate: <branch> <hours>h <lines>L <sign>` (production lines only—tests are tracked separately and never offset production growth; `-` shrink, `+` grow, `0` neutral; calibrate later wave estimates from `wave/<n>.md` actuals without raising `Ceiling:`, and never drop data-integrity guards to chase a `-` line target).
- **One slice / one fix = one fresh leaf thread:** Never reuse a leaf writer thread across slices or repeated rebuilds. Launch up to 8 parallel writers per wave (an orchestrator attention cap, not machine RAM—parallel `implementor`s may run across genuinely disjoint tracks) on disjoint file sets, each in its own worktree cut from `crusade/<run>`. Land shared contracts on a base commit first, include the 5-Line Seam Contract (`delegate`) for slices touching shared state/lifecycle/contracts, and share settled contracts verbatim in every affected brief.
- **Writer proof bar:** Typecheck + touched real harnesses/math suites + the repo guards (`ts/tests/repo-guards`) locally in the writer's worktree (plus guards/importers on deletes/renames). **Never write mocked unit tests (`vi.mock`, jsdom, or synthetic wire snapshots)**—prove invariants via types/SQL constraints, repo guards, pure domain math, real Layer-swapped harnesses, or real Chromium/`p3`/Revit drives. Fixture or stand-in Revit worlds never certify real Revit write or gate contracts. No full suites, no mutants. Brief sets the box: 60 active minutes and the line target. Report must include commit SHA + last test output, plus concise structured receipt (`Outcome`, `Did`, `Ran -> saw`, `Not verified`, `Blocked`, `Where`). Any deleted behavioral test in the receipt names where its coverage moved (or "internal wiring only") for `purger` to verify. Never cherry-pick.
- **One owner per driven defect:** One fix thread keeps a driver finding from diagnosis to re-check. Its brief names the journey command, repo guards, and finished user-visible state. It proves the journey red at base, fixes, re-drives the same journey green on its own branch, and hands off the branch with that evidence. `driver` stamps the merged tip from that evidence and drives again only if the merge brought in other changes to the row's folders.
- **One end gate, candidate tail:** No routine gate per slice or wave—never erect per-branch pre-merge review gates inside a wave (`purger` owns tip review). Once planned waves close, `integrator` names a green candidate whenever `driver` is free; `driver` drives voided journey rows (or a full pass only when the plan names a release). The first confirmed product failure ends the pass: `driver` files it at once and drives nothing more on that candidate, and the fix makes the next one. After two fix waves, revert a tail regression and mark its original defect Owed.
- **Live speed claims:** Prefer retained captures or a Linux measurement. The plan lists each live speed claim with its threshold and the number of paired runs that can settle it; if the run cannot afford that many, say so and leave the claim unresolved. Alternate before and after on an otherwise idle machine, and stop once the claim is settled.
- **Owner's machine:** When proof needs a machine the owner also uses, say so before the first job, group that work, and give the expected finish in every progress update. Say "safe to close" as soon as the last job has ended and its evidence is copied off.
- **Quota:** Work never waits for a quota reset while another provider can do it. Relaunch the stopped role or child from its charter on another provider, within the review rules in `AGENTS.md`, and add it to the stance table.
- **Parking & end:** The run ends when every test row has the final candidate's suite result, every journey row carries a `PROVEN` stamp (or is ruled Owed), and no backlog line is left unhandled. If only owner-only proofs remain, park: cancel the wake, stop held resources, report what waits on the owner.

## Sensor-driven loop mode (optional)

For signature-driven campaigns without full 5-role staffing, freeze a declaration with the owner before wave 0 (every field filled):
`PLANT` (repo/ref/branch), `SENSOR` (deterministic command printing signatures + denominator—baseline twice to verify determinism), `SIGNATURES` (frozen list; off-list work is Owed), `OBSERVER` (if model-assisted), `THRESHOLD`, `ACTUATOR` (agent/model/effort/timeout/files), `LIMIT` (agents per wave, max 2 attempts per signature), `MODE` (`manual|auto`), `GATES`, `LEDGER`.

- Controller never edits the tree or merges; one actuator per disjoint signature/file set; never extend timeouts mid-move.
- A signature closes only when the sensor's next reading stops seeing it; record sensor errors as errors, never zero.
- Record each move as `ADOPT`, `KILL`, or `FALSIFIED` (with evidence). Stop when all signatures resolve or after two consecutive dry waves.

## This repo

- Standing charters live in `.agents/roles/` (`root`, `implementor`, `integrator`, `driver`, `purger`). Root a run on Neon (`gemini-4-neon`), or on Opus (`claude-opus-5-5`) when the plan is heavy on live Revit proof.
- Root the run on a Linux checkout on `ext4` (`execute` → "Windows and installers"): writers' worktrees land there, and only `windows-desk` rows (Revit, WPF, MSI) leave as exit-5 `NEEDS` requests. Started on Windows? Re-root to a Linux host through your environment's dispatcher when one is available, before creating a run directory or partners, unless the owner said to stay.
- Run directories live under `.artifacts/runs/<run>-<yyyymmdd>/`; remove worktrees/scratch dirs with `python tools/clean.py <path>`.
- Runbook mechanics (custody, `machine.py` admission, `tools/acceptance.py`) live in `execute`; run scripts (`cycle.py`, `pulse.py`, `cadence.py`) live in `retro`; model routing lives in `delegate`.
