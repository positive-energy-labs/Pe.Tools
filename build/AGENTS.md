# Product signing

The SDK owns release orchestration, bundle creation, MSI validation and receipts.
The manifest names one command per app in `tools/stage_payload.py` and the final
`release.signMsi` callback.
- `Program.cs` signs product executables and the `Pe.*.dll` files beside them,
  checks Node separately, and rechecks the staged apps and both add-in families
  against the bundle before MSI signing.
  Reserve callback stdout for the final SHA-256 line.
- The SDK runs payload builds at once. Each restores and builds under its own
  `PeArtifactsRoot`, so projects they share never share `obj`.
- `PackageSigning.cs` owns identity, timestamp, development refusal and unsigned
  policy. Every distribution child must run with development signing disabled.
- Use `dotnet build build/Build.csproj -c Release` to compile the signer.
  SDK `dev-sign pack` reuses the release steps with the exact local identity.
  Keep its packages and receipts under `.artifacts/dev-sign/`.
- The SDK installer receipt must match the final MSI. Never patch a receipted file.
