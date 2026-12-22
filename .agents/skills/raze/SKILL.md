---
name: raze
description: "Recover real obligations from a bloated subsystem or layer and collapse or cleanroom it to its smallest honest core without silent capability loss. Trigger on \"raze\", \"theoretical floor\", \"find the floor\", \"too many layers\", \"collapse this subsystem\", \"burn it down\", or \"cleanroom rewrite\". Not for open greenfield shape exploration (`muse`), cleaning up scaffolding toward a settled shape (`close`), or multi-wave autonomous execution (`crusade`)."
argument-hint: "Which subsystem or layer is bloated, and what capabilities or invariants are non-negotiable?"
scope: general
---
# Raze

Every line is a claim future agents will honor, wrap, and copy; layered slop misleads every later change. Treat existing code as **evidence of requirements and a hypothesis about design**—recover the requirements, challenge the hypothesis. Be ruthless about machinery, conservative about semantics, and explicit about every intentional loss.

**Priority:** (1) zero silent capability loss, (2) fewer concepts, owners, and seams, (3) fewer lines. Silent capability loss fails the pass regardless of diffstat.

**Scale to risk:** for a small cut (~1–2k lines, one owner), keep the ledger and floor as brief working notes; use full artifacts, spikes, and cold review when uncertainty or blast radius is high. Never scale away capability accounting or verification.

## 1. Excavate obligations and judge per piece

A **capability** is an observable behavior, invariant, failure response, or external compatibility obligation; tables, adapters, flags, and mocks are **machinery**. Trace **outside-in** (entry points, callers, config, stored state, effects) and **inside-out** (consequential branches, integrity guards, bug-fix history) so dormant features and hard-won edge cases are not mistaken for dead code.

- **Classify provenance and disposition separately from code:** tag each observed obligation as `relied-on`, `emerging` (dormant/half-wired with intent evidence), or `experimental` (unmerged exploratory branch), and assign one disposition—**Retain** (preserve and verify), **Change** (revise semantics with owner approval), **Retire** (remove with owner approval), or **Unresolved** (ask owner; if unanswered, preserve unchanged or narrow scope).
- **Owner approval for narrowing:** removing or weakening any `relied-on` or `emerging` capability—including defaults, failure handling, or "simplifying away" a mechanism—requires owner sign-off. `experimental` items are proposals, not owed obligations.
- **Compatibility needs a named external holder:** verify from releases or consumers whether persisted data or wire contracts exist off dev machines. Without one, break internal contracts cleanly and migrate internal call sites in the same cut—never add shims or freeze unshipped schemas.
- **Judge readiness per piece:** a piece is ready when its obligations can be stated without guessing product semantics. Verdict each piece independently: **take as-is** (`close`), **collapse in place**, **cleanroom**, or **park** pending an open product decision (`grill` or `muse`; keep parked code on the reference branch, never merge it temporarily).

## 2. Indict seams and falsify the floor

Ask: *"If none of this existed, what is the smallest intelligible core that carries the retained obligations?"* Use this **theoretical floor** to break anchoring bias—never as a line quota or code-golf license.

Strip domain nouns to unmask accidental platforms (homegrown databases, sync engines, IPC frameworks, UI kits, schedulers) and question seams with split-brain reconciliation, high translation-to-decision ratios, or 1:1 wrappers lacking a real trust, lifecycle, or portability boundary. *When a swap saves almost nothing because of surrounding seams, indict the seams, not the floor.*

Collapse by removing unneeded mechanisms (owner-approved if behavior narrows), adopting an existing primitive or library when its adapter plus failure modes genuinely cost less than owning it (prefer already-installed dependencies), or cleanrooming a minimal domain core without inventing a new speculative framework. Never fuse unrelated concerns into a god-module to cut module count.

**Falsify the floor before coding:** anchor to the intended landing revision, crediting obligations its existing primitives already satisfy, and account for every non-trivial branch and guard (subsumed by invariant, handled by primitive, budgeted in core, or proposed for retirement). Measure production and tests separately—test cuts never offset production growth—net of everything added, counting relocations as zero and each deleted line once via diff tooling rather than grep. Spike load-bearing swaps on real fixtures. If the verified floor is close to current size, report that and stop—a rewrite must earn its migration cost.

## 3. Cut over, verify, and lock

Widen diagnosis to find every owner of scattered rules, then **freeze one cut-line for execution**—a cut adds no new obligations (log new capability or interface ideas as proposals for a separate map, and flag material scope expansion first). Cleanroom when boundary behavior is independently verifiable, cutover is clean, and in-place edits would drag old decomposition forward; otherwise collapse in place. If the work spans multiple cut-lines or sessions, stop with the ledger, falsified floor, spikes, and blueprint and hand execution to `crusade`.

Lock proofs for every **Retain** obligation at the cut-line before deleting code (write characterization tests first if none exist); approved changes or retirements update tests only against their ledger row. Before deleting any mocked/seam-coupled test, lift every unique domain invariant to the boundary and note where coverage moved (or "none—internal wiring only"). Cut over with zero surviving coexistence bridges or legacy flags; settle newly discovered behavior in the ledger before cutting.

Close with **two-way accounting** (every old obligation mapped to a surviving home + proof or approved retirement; every surviving module mapped to a retained obligation) and a **cold whole-subsystem review** by an independent reader (not just the diff) hunting dropped behavior and remaining redundant mechanisms, unnecessary hops, or split sources of truth. Fix all correctness gaps; cap discretionary structural follow-up to one pass. Lock recurring failure modes with enforcement the repo already has (boundary/import/owner checks—never permanent repo-wide LOC caps).

## This repo

- On `crusade` handoff, the ledger and blueprint become the effort map: each `Retain` obligation becomes a `ROWS.md` row, each unruled `Retire` an `OWNER-QUEUE.md` item defaulting to preserve, excluded work stays named, and signed `Estimate:` lines measure net production delta from the landing baseline to the verified floor under one owner-fixed `Ceiling:`. `purger` owns the cold whole-subsystem read, structural ratchets, and test-witness verification.
- Outside a `crusade`, run the cold read via a separate subagent (`delegate`) and record durable verdicts in the feature ledger (`docs`).
