---
name: close
description: Consolidate and harden a prototype or fast feature sprint into its clean, real, no-shim architecture. Trigger on "close", "close the chain", "make it real", "harden this", "clean up the mess", "cutover", "promote this prototype", "tear out the shims", or after rapid feature iteration when temporary machinery has piled up. Not for picking between open shapes; that is `muse` or `protoui`.
argument-hint: "Which feature or chain, what's real, and what's still shim or temp scaffolding?"
scope: general
---
# Close

Fast prototyping and agentic feature sprints naturally pile up shims, parallel paths, and temporary bridges. `close` is the gear where you stop bolting things on, collapse the whole chain to its clean greenfield shape, delete dead machinery, and prove it works end to end on real parts.

## Loop

1. **Census the debt.** Walk the entire chain—surface through backend, state, and persistence—and list every stub, mock, fallback, compatibility adapter, duplicate owner, and temporary workaround. Order them by dependency and architectural drag.
2. **Collapse to the clean greenfield shape.** Replace shims and parallel paths with one clear owner per concept. Prefer breaking compile over leaving temporary adapters or legacy paths alive. Delete dead code and its orphaned tests together.
3. **Settle surprises honestly.** If replacing a shim exposes an open product or backend design choice, pause to settle it (`grill` for decisions, `muse` if the underlying shape is still open) rather than inventing a new workaround.
4. **Prove the real chain end to end.** Drive the complete workflow on real parts (not fixtures or mocks alone) and inspect the actual outcome. Add focused end-to-end or integration tests last to pin linkage.

Persist open gaps or intentional deferrals as Owed lines (`docs`). Done means shims and temporary scaffolding are zero (or explicitly deferred) and the real end-to-end flow has been verified.
