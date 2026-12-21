# build

Use `dotnet build` for compile verification. This package owns `pack`, which produces
the Revit bundle and one per-user MSI.

## Critical Entry Points

- `Program.cs` - command/option registration for `pack`.
- `Modules/ResolveBuildMatrixModule.cs` - packaging configuration resolution from SDK-facing repo props.
- `Modules/ResolveBuildLayoutModule.cs` - resolves the build-side `ProductLayoutAuthority`.
- `BuildArtifactLayout.cs` - repo-local `.artifacts` topology: build, publish, staging, package, installer, and tools roots.
- `ProductLayoutAuthority.cs` - repo/artifact path authority: repo root, artifact layout, and SDK installer payload/receipt paths. Installed-layout facts come from `product.payloads.json`, read directly where needed.
- `Modules/CreateBundleModule.cs` - publishes the Revit matrix once for both desktop and installer packaging.
- `Modules/CreateInstallerModule.cs` - stages product payloads and delegates MSI composition to the SDK.
- `Modules/ValidateSolutionParityModule.cs` - `.slnx` parity validation without treating `.slnx` as build truth.

## Validation

From the repo root, `dotnet run --project build -c Release -- pack` builds both artifacts.
See [build guidance](../docs/BUILD.md) for runtime verification.

## Living Memory

- `Directory.Build.props` owns the repo Revit year list and default year consumed by the SDK.
  `product.payloads.json` selects the desktop payload years from that list.
- `Pe.Revit.Sdk` owns project taxonomy, target-framework projection, Revit package policy, deploy, and generated configuration behavior.
- `Pe.Revit.Versioning` owns Revit suffixes outside MSBuild.
- `product.payloads.json` owns the installed layout; `Pe.Shared.Product` owns product identity and product-owned local/user paths; `ProductLayoutAuthority` owns repo/artifact topology.
- `BuildArtifactLayout` owns `.artifacts/...` path math. Do not recreate `.artifacts`, `packages`, `publish`, `staging`, or installer output roots in modules.
- `CreateBundleModule` builds the product-specific Revit source once; `CreateInstallerModule` builds
  Host and Pea, then consumes that Revit output. Pass the checked `product.payloads.json`
  unchanged to `pe-revit msi`. Bind the installer receipt to the final MSI bytes after signing.
- `./build` owns the isolated build mode and writes to `.artifacts/...` through `ProductLayoutAuthority` / `BuildArtifactLayout`.
- The default Revit target remains `Debug.R25`.
- `--configuration <BuildType>` narrows ordinary desktop packaging to one selected
  configuration such as `Release.R25`. Installer packaging is the exception: releases must contain
  every desktop year in `product.payloads.json` and reject `--configuration`.
- Installer Revit publish roots under `.artifacts/publish/installer/revit/...` are staged by `pack`.
- `.slnx` is IDE organization and parity input only; it is not the build-matrix source of truth.
- `.slnx` and configuration strings are compatibility surfaces, not the intended orchestration authority.
- Successful `./build` output does not mean the live Revit session has fresh runtime assemblies.
- Attached validation belongs to `pe-revit test --attach` and `pe-revit session hr`. Do not use `./build` for runtime freshness.
