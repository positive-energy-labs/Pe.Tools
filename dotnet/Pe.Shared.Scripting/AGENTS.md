# Pe.Shared.Scripting

## Scope

Owns Revit-neutral scripting primitives shared by Revit-hosted execution and future host-composition runners: source sets, compilation helpers, entry-point syntax discovery, diagnostics, and Pod inputs.

## Purpose

`Pe.Shared.Scripting` is the reusable scripting core. It must stay free of Revit API, UI, bridge, host implementation, and filesystem-runtime assumptions so `Pe.Revit.Scripting` can remain a thin Revit adapter over shared authoring contracts.

## Critical Entry Points

- `Execution/ScriptSourceSet.cs` - shared source-file/source-set and compilation result models.
- `Execution/ScriptCompilationService.cs` - Roslyn compile helper with caller-supplied default usings and metadata references.
- `Analysis/ScriptEntryPointResolver.cs` - syntax-only container entry-point discovery.
- `Execution/ScriptPodSourceNormalizer.cs` - validate captured files, select the entrypoint and assemble the compilation.
- `Pods/*` - Revit-neutral Pod manifest models and validation rules.

## Validation

- `dotnet build .\dotnet\Pe.Shared.Scripting\Pe.Shared.Scripting.csproj -c Debug.R25`
- Also build the consuming adapter after changes: `dotnet build .\dotnet\Pe.Revit.Scripting\Pe.Revit.Scripting.csproj -c Debug.R25`

## Living Memory

- Keep this package Revit-neutral. The script or library owns its native transactions in Revit.
- Select one captured entrypoint. Include other `.cs` declarations, skipping independent statement bodies and unselected `.csx` files.
- Keep manifest validation and settings composition here. Resolve members by manifest id and relative path.
