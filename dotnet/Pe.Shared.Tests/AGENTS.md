# Pe.Shared.Tests

## Scope

Owns ordinary non-Revit tests for shared contracts, host boundaries, product layout, storage runtime, automation DTOs, bridge request evidence, partition geometry, takeoff workflows, and proven portable family diff/projection helpers.

## Purpose

`Pe.Shared.Tests` keeps year-neutral and out-of-proc package behavior out of the expensive Revit-backed harness. It must not use `ricaun.RevitTest`, `UIApplication`, live `Document`, Revit transactions, or the attached or fresh proof targets. It runs on Linux too, so nothing here may need WPF.

## Validation

```powershell
dotnet tool run pe-revit -- test --project dotnet/Pe.Shared.Tests/Pe.Shared.Tests.csproj
```

Deterministic proof; no Revit. A passing run proves ordinary package behavior only; it does not prove loaded Revit runtime freshness.

## Living Memory

- Keep tests only when they protect package-level capability or durable public contracts.
- Delete or quarantine brittle constant/schema/path pinning unless it protects a user-facing authored file, storage contract, host operation contract, product layout, or automation input/output contract.
- Do not add Revit API package references here. If a no-document test needs Revit-runtime target frameworks, keep it in `Pe.Revit.Tests/LibraryBehavior/NoDocumentRuntime/` until a better package seam exists.
