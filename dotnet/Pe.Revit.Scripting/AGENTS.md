# Pe.Revit.Scripting

## Scope

Owns the Revit-side scripting runtime: workspace bootstrap, source normalization, dependency resolution, compile/load/execute, artifact output, and Revit-thread operation handlers.

## Purpose

`Pe.Revit.Scripting` turns inline snippets or workspace source files into a running `PeScriptContainer` inside Revit. Keep this package focused on execution mechanics; host HTTP, session management, and product prompting belong elsewhere.

## Critical Entry Points

- `Execution/RevitScriptExecutionService.cs` - normalize -> resolve -> compile -> load -> instantiate -> execute -> complete.
- `Pods/ScriptPodPreparationService.cs` - compose Pod members and resolve their dependencies.
- `Pods/PodRuns.cs` - the one run shape: `<state root>\state\Runs\<pod-id>\<runId>\` with `receipt.json`, for every apply and every execution. A pod may sit in a shared home (ADR 0037), so a run writes no byte into it.
- `Transport/ScriptingBridgeMessageHandler.cs` - scripting operations dispatched by the shared operation runner.
- `Bootstrap/ScriptWorkspaceBootstrapService.cs` and `Bootstrap/ScriptFileTemplates.cs` - a pod's create-exclusive authored seeds, and the two per-machine files outside every home: `ProductPathing.MachinePropsPath` (the Revit and Pe references every pod's `PeScripts.csproj` imports) and the agent guide under `state\Agent`.
- `References/ScriptReferenceResolver.cs` - script project reference/package resolution.
- `Execution/ScriptAssemblyLoadService.cs` - runtime assembly map and load context.
- `Storage/ScriptArtifactWriter.cs` - path-safe CSV/JSON/text artifacts into the run `PodRuns` opens, beside that run's `receipt.json`.
- `Context/RevitScriptContext.cs` and `Context/PeScriptContainer.cs` - script authoring surface.

## Validation

- Prefer focused scripting tests in `dotnet/Pe.Revit.Tests/LibraryBehavior/Scripting/RevitScriptingPortTests.cs` before broad Revit runs.
- If the authoring contract changes, update `Bootstrap/ScriptFileTemplates.cs` in the same pass.
- Attached scripting uses assemblies already loaded in the dev session. After runtime package edits, restart the session through the SDK before attached `pea script ...` validation; isolated `dotnet build` is not runtime freshness proof.

## Execution contract

- Author offline. For execution, use the exact document and the host's captured Pod inputs. Resolve one concrete `PeScriptContainer` in the selected source. Keep inline snippets independent of workspace files.
- Scripts run as in-process C# and own their transactions in every document. Read directly, even on a read-only document. Use `Transact` for one edit or `TransactGroup` for several commits that should roll back together on an escaping exception. Close every transaction. Cancellation is cooperative.
- Earlier commits can survive failure or Stop. An explicit `rollback: true` preview wraps only the writable target document, leaving other documents and files exposed to real changes. Inspect `changes`, `failures` and diagnostics, then read back the affected state. Unknown retention needs verification.
- `suppressDialogs` answers Revit dialogs during unattended execution. Avoid custom modal UI and never rely on a dialog answer.
- Use `WriteLine` for diagnostics and `Artifacts` for durable output. Reserve `input.json` and `receipt.json` for the run. Inline runs use `_no-pod` and leave separate source traces.
