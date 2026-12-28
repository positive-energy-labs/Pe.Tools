# Pe.Revit.Tests

Tests that need a real Revit. How to run them is in the root `AGENTS.md` and the `execute` skill; never use raw `dotnet test` here.

## What belongs here

- **A test earns its place** by protecting package behavior, recording how Revit really behaves, or diagnosing the environment. Delete the rest.
- **`Proofs/`** records Revit and API behavior; say so in the test. **`LibraryBehavior/`** covers our packages. **`Diagnostics/`** and **`Performance/`** are `[Explicit]`.
- **A test that needs no Revit goes in `Pe.Shared.Tests`,** once it has actually run there. Needing no `Document` does not prove it can load without Revit.
- Check constrained families across several types or parameter values. One state hides broken associations.

## When a result surprises you

- **The fix seems missing.** The Revit may be running old code: look for a new log line before you doubt the logic. Restart after changing members, signatures, enums, records or nested types, or on `ENC0003` or `ENC2014`. Never shape a fix to suit hot reload.
- **A Family Foundry test fails.** Find the layer in this order: compiler validation, authored profile, operation logic, transaction warnings, snapshot. Otherwise a profile mistake looks like an API bug. The run prints its output folder after `[PE_FF_TEST_OUTPUT_DIRECTORY]`.
- **A test Revit outlives its run.** `pe-revit session reset --launch <session> --unsaved discard`, for sessions you started.
