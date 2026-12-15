---
name: close
description: Consolidate and harden a prototype or fast feature sprint into its clean, real, no-shim architecture—or safely purge dead code and duplicate paths. Trigger on "close", "close the chain", "make it real", "harden this", "clean up the mess", "cutover", "promote this prototype", "tear out the shims", "purge", "prune", "dead code", "what can we delete", or after rapid feature iteration when temporary machinery has piled up. Not for picking between open shapes (`muse`, `protoui`) or demolishing accreted architecture down to its capability floor (`raze`).
argument-hint: "Which feature or chain, what's real, and what's still shim or dead scaffolding?"
scope: general
---
# Close

Fast prototyping and agentic feature sprints naturally pile up shims, parallel paths, and temporary bridges. `close` is the gear where you stop bolting things on, collapse the whole chain to its clean greenfield shape, delete dead machinery safely, and prove it works end to end on real parts.

## Loop

1. **Census the debt and blast radius.** Walk the entire chain—surface through backend, state, and persistence—and list every stub, mock, fallback, compatibility adapter, duplicate owner, and temporary workaround. Before deleting across ≥3 files or removing an entry point, census all callers and doors so you never delete a live surface or the last door to a capability; confirm anything not already superseded.
2. **Collapse to the clean greenfield shape.** Replace shims and parallel paths with one clear owner per concept. Prefer breaking compile over leaving temporary adapters or legacy paths alive. Delete dead code and its orphaned tests together—never chase raw net-LOC-down at the expense of data-integrity guards or error handling.
3. **Settle surprises honestly.** If replacing a shim exposes an open product or backend design choice, pause to settle it (`grill` for decisions, `muse` if the underlying shape is still open, `raze` when the census shows the shims are the architecture itself) rather than inventing a new workaround.
4. **Prove the real chain end to end.** Drive the complete workflow on real parts (not fixtures or mocks alone) and inspect the actual outcome. Add focused end-to-end or integration tests last to pin linkage.

Persist open gaps or intentional deferrals as Owed lines (`docs`). Done means shims and temporary scaffolding are zero (or explicitly deferred) and the real end-to-end flow has been verified.
