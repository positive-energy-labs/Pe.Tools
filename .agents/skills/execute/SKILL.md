---
name: execute
description: "Choose how to prove a change and run it in Revit, a browser, Windows Sandbox or on another machine. Trigger on \"run\", \"test\", \"build\", \"prove it\", \"drive it\", \"spin up\", \"dev server\", or before a Revit session, browser check, installer check, long process, or proof claim."
scope: repo
---
# Execute

Name the behavior a user expects. A build proves compilation. Matching proves which code loaded. Exercise that code and observe the effect through a second path. Preserve the failing state. Call a failure pre-existing only after reproducing it on the base.

## Start with the claim

| Claim | First entry |
|---|---|
| Logic or Host behavior | `pnpm --dir ts/apps/host exec vp test run tests/<file>` from the relevant package, or `mise run test-cs` |
| A person can use the page | Extend `ts/products/<product>/web/journeys/` or `ts/tests/e2e/` with real browser input. For a page and Host alone use `ts/tests/proofs/tests/` |
| Library behavior inside Revit | `mise run test-revit -- --help`. Use `--fresh` to prove startup before landing |
| Product behavior in Revit | `pnpm --dir ts/tests/proofs exec vp test run <name>`, optionally `-t <case>` |
| Interactive exploration | `dotnet tool run pe-sdk -- session match --project dotnet/Pe.App/Pe.App.csproj --year 2026 --background`, then `ops` on the named session. Match again after edits |
| Installed behavior | `mise run prove-installer -- --help`. Check existing candidate CI evidence first. Installation and running the installed product are separate claims |

For the browser guide run `pnpm --dir ts --filter @pe/pea pea browser guide`. For SDK operations, documents and dialogs use `dotnet tool run pe-sdk -- <verb> --help`. Inspect the machine's model aliases with `node ts/tests/proofs/src/models.ts`.

## One useful proof

Read `ts/tests/proofs/fixture.proof.ts`. One test changes a disposable model and settings through the Host, then asks Revit what it sees. The next verifies that reuse left no changes behind. Extend a real journey before inventing a harness.

Use `withRevit` in `ts/tests/proofs/<name>.proof.ts`. Declare `screen: true` for a visible Revit or desktop input, `fresh: true` when startup matters. The fixture owns matching, disposable copies, Host and cleanup. Never open a user's project by file association. A reload still needs a behavioral check.

Type-check before using a live seat (`pnpm --dir ts/tests/proofs exec tsrs --noEmit --singleThreaded`). Submit independent work as soon as ready. Pass exit-5 requests intact. Let queued work wait or retry. A deferred job proves nothing. Keep the commit, verdict and evidence path. Group owner-only steps and leave a running dev checkout on its branch.

## Changing PeSdk

Prove the SDK in its own repo with its `execute` skill. Prove adoption here separately. Align `global.json`, `.config/dotnet-tools.json` and the SDK client catalog in `ts/pnpm-workspace.yaml`, refresh the lockfile with `pnpm --dir ts install`, then run `mise run setup`, `mise run codegen` and the consumer proofs. Use user-local package sources for unpublished experiments.
