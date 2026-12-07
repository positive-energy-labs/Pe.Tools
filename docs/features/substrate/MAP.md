# Architecture Floor & SDK Convergence Map

> Live effort map for Crusade `arch-floor-20261206` (Waves 0–1 horizon; pauses before Wave 2 UI).
> **Pe.Tools base SHA:** `03f97e8b085ed1aaf111bc710f8749a27644bc85`
> **Pe.Revit.Sdk base SHA (`origin/master`):** `023f2de2d60f9d772ea0d60f6dbabb63ee7160a1`
> **Integration branch:** `crusade/arch-floor-20261206`
> **Companion ADR:** `docs/adr/0066-architecture-floor-and-alchemy-cutover.md`
> **Source manifesto:** `.artifacts/library-floor/ARCHITECTURE-MANIFESTO-DRAFT.md`

## Nouns and invariants

- **Compass floor (~105K–135K LOC):** The irreducible MEP/Revit capability core. Every wave retires real authored code or an entire failure class; no "both exist" merges (`Move != Delete`).
- **One Revit Door:** All `Pe.Tools` product operations (104 ops in `OpRegistry.All`) run through `Pe.Revit.Sdk`'s loopback HTTP bridge (`http://127.0.0.1:{port}/`, `X-Pe-Revit-Token`, 16 MiB streamed body cap, disk artifact refs) + token-gated SSE push stream (`GET /events?afterSeq=N`). Zero parallel WebSocket bridge (`BridgeAgent`, `/api/bridge`) and zero NuGet dependencies inside standalone `Pe.Revit.Bridge.dll`.
- **Truthful native receipts (ADR 0050):** `OpAttempt` + `OpReceipt` carry optional raw-JSON `touched` and `evidence` fields verbatim through `/op/run`, `.response.json`, and `pe-revit op result`. Lost replies stay open until settled by native observation.
- **Canonical SDK clients:** `Pe.Tools` consumes shipped `@pe/revit-client` and `Pe.Revit.Client` packages from `Pe.Revit.Sdk` directly — zero vendored copies of `pe-service.ts`, `pe-service-host.ts`, or `PeServiceDiscovery.cs`. Product-specific `Secret` token redaction stays in `Pe.Tools` via SDK's `wrapToken` hook.
- **Single Effect release (`4.2.0`):** Every `ts/` workspace package resolves `effect@4.2.0` + `@effect/*@4.2.0` (verified compatible with Alchemy `2.0.0-beta.88` + Domain Story), with packaged `Pe.Host.exe` SEA boot proven.
- **kp-pc friendliness:** Respect `placement.toml` local defaults and `python .agents/skills/execute/machine.py run <kind>` memory admission + `PE_LOCAL_MAX_WORKERS=4`. Never run concurrent full suites; clean worktrees only via `python tools/clean.py <path>`.

### 5-Line Seam Contracts

#### W0-B · Canonical SDK Clients (`@pe/revit-client` + `Pe.Revit.Client`)
1. **Source of Truth:** `Pe.Revit.Sdk` owns CLI envelopes, service discovery, and service receipt mechanics; `product.payloads.json` owns `Pe.Tools` identity.
2. **Identity Key:** SDK release version (`0.1.0-beta.236`) + contract digest identify the client pair; scoped service name + instance ID + process start identify a launch; PID verifies liveness.
3. **Effect Stamper & Durability:** After bind, SDK claim persists actual port by atomic receipt replacement; release compares incarnation before deleting; `Pe.Tools` scopes `Secret` credential registration/revocation via `wrapToken`.
4. **Wire/Package Boundary:** Consume packaged `@pe/revit-client` and `Pe.Revit.Client` (using explicit NuGet assembly alias in `Pe.App` and `Pe.Shared.Tests` to avoid `Pe.Revit.Loader`'s duplicate `PeServiceDiscovery` type). Keep `pe-revit-wire.ts` and `product.g.ts` projections.
5. **Deleted Owner:** Delete `ts/packages/host-contracts/src/vendor/pe-service.ts` (1,043L), `ts/packages/host-contracts/src/vendor/pe-service-host.ts` (236L), and `dotnet/Pe.Shared.HostContracts/Vendor/PeServiceDiscovery.cs` (183L).

#### W0-C · `parse5` Pod Page Offline Export Scanner
1. **Source of Truth:** `parse5@8.0.1` HTML AST (`parse` / `parseFragment` with `DefaultTreeAdapterMap`) of `index.html`, validated by `validatePageHtml(original, true)`.
2. **Identity Key:** `sha256` of final serialized & secret-masked HTML bytes (`pageExportKind.in(input.exports, sha256)`).
3. **Effect Stamper & Durability:** `exportPage` writes content-addressed `.html` via `writeArtifact` to `input.exports` (machine state, never Page folder).
4. **Wire/Package Boundary:** `exportPage(input: PageExportInput)` signature and return shape `{ html, sha256, path, provenance }` stay unchanged; zero new deps (`parse5@^8.0.1` already in `ts/apps/host/package.json`); health guard count for `page-export.ts` stays `<= 8`.
5. **Deleted Owner:** Hand-rolled HTML tag/attribute regexes (`attributes()`, `replaceAsync` HTML pass, regex `<head>`/forbidden-tag/`needsPe` checks) in `ts/apps/host/src/page-export.ts`.

#### W0-D · Effect `4.2.0` Workspace Upgrade
1. **Source of Truth:** Workspace `package.json` manifests pin `effect@4.2.0`, `@effect/atom-react@4.2.0`, `@effect/platform-node@4.2.0`, and `ts/pnpm-lock.yaml` records exact resolution.
2. **Identity Key:** Every `ts/` package resolves the identical Effect `4.2.0` release; Host WebSocket tests share `runtime`'s `ws@8.23.1` constructor.
3. **Effect Stamper & Durability:** Update manifests + lockfile together; verify via fresh `vp i --frozen-lockfile --prefer-offline`, `pnpm verify`, and booting packaged `Pe.Host.exe --no-revit` (keeping the Rolldown `NodeSocket.js` pack workaround).
4. **Wire/Package Boundary:** Published Effect `4.2.0` exports only; keep Alchemy in `.artifacts/library-floor/alchemy-probe`; preserve all Host wire and persistence contracts.
5. **Deleted Owner:** Stale `@effect/platform-node-shared` `4.0.2` override in `ts/pnpm-workspace.yaml`, removed `NodeSocket.NodeWS` re-export usage in `websocket-lifetime.test.ts`, and redundant crypto-layer wrappers in `fans-native.fixture.ts` and `fans-work-fixture.ts`.

#### Wave 1 · One Revit Door (`Pe.Revit.Bridge` <-> `Pe.Host`)
1. **Source of Truth:** `Pe.Revit.Sdk` owns `RevitTaskQueue`, `OpAttempt`, `OpReceipt`, loopback HTTP transport (`http://127.0.0.1:{port}/`, `X-Pe-Revit-Token`, 16 MiB streamed body cap), and push document events (`GET /events?afterSeq=N` token-gated SSE).
2. **Identity Key:** Attempt ID (`op/{id}`) for commands/cancellation/recovery; `(incarnationId, monotonic seq)` for SSE event streams and reconnect resync.
3. **Effect Stamper & Durability:** Terminal `/op/run`, `.response.json`, and `pe-revit op result` carry optional raw-JSON `touched` and `evidence` verbatim; `POST /op/{id}/cancel` cancels cooperatively; SSE emits initial `snapshot` + immediate lifecycle deltas + 750ms trailing-edge debounced `DocumentChanged`.
4. **Wire/Package Boundary:** Standalone single-DLL `Pe.Revit.Bridge.dll` (zero runtime NuGet deps across `net48` + `net8.0`); bulk scenes stay disk artifact refs (`PSC1`); `Pe.Tools` binds all 104 `OpRegistry.All` ops via `SdkOperations.Bind` and implements `RevitBridgeLive` in `ts/apps/host/src/bridge.ts` over SDK HTTP+SSE.
5. **Deleted Owner:** `Pe.Tools` parallel WS bridge — 11 C# bridge files + 4 C# WS tests + `bridge-admission.ts` + `host-internal/src/dispatch.ts` + `bridge-protocol.ts` + 7 TS WS tests + `op.cancel`.

## Ordered deletable slices

*(Estimates uncalibrated until Wave 0 closes.)*

Wave: 0 w0-docs w0-a w0-b1 w0-b2 w0-c w0-d w0-b-guards
Wave-Status: 0 ACTIVE
Estimate: w0-docs 0.5h 180L +
Estimate: w0-a 1h 270L -
Estimate: w0-b1 2.5h 183L -
Estimate: w0-b2 3.5h 1150L -
Estimate: w0-c 1.5h 40L +
Estimate: w0-d 4h 90L +
Estimate: w0-b-guards 1h 30L -

| Slice | Stage | Repo | Disjoint File Set | Falsifier (`ROWS.md`) | Observed Paths |
|---|---|---|---|---|---|
| `w0-docs` | 0.1 | `Pe.Tools` | `docs/adr/0066-architecture-floor-and-alchemy-cutover.md`, `docs/ARCHITECTURE.md`, `docs/features/substrate/MAP.md` | Markdown links & ADR format valid | `docs/adr/`, `docs/ARCHITECTURE.md`, `docs/features/substrate/MAP.md` |
| `w0-a` | 0.1 | `Pe.Tools` | Delete `dotnet/Toon/*`; edit `Pe.Tools.slnx`, `dotnet/Pe.Revit.Global/Pe.Revit.Global.csproj`, `dotnet/Pe.Revit.Global/Services/Aps/ParametersServiceCache.cs`, `dotnet/Pe.Revit.Global/Services/Host/BridgeAgent.cs` | `T-W0-A`: `dotnet build Pe.Tools.slnx` green + zero `Toon` refs | `dotnet/Pe.Revit.Global/`, `Pe.Tools.slnx` |
| `w0-b1` | 0.1 | `Pe.Tools` | `product.payloads.json`, `dotnet/Pe.Shared.HostContracts/{Pe.Shared.HostContracts.csproj,Transport/HostEndpoint.cs,Vendor/PeServiceDiscovery.cs,AGENTS.md}`, `dotnet/Pe.App/{Pe.App.csproj,Host/TsHostLauncher.cs,Analytics/PostHogAnalytics.cs}`, `dotnet/Pe.Shared.Tests/{Pe.Shared.Tests.csproj,Product/DeploymentRuntimeContractTests.cs,Product/RuntimeOwnershipTests.cs}` | `T-W0-B` (C# half): `dotnet build` (`net48`+`net8.0`) + `Pe.Shared.Tests` green, zero `Vendor/PeServiceDiscovery.cs` | `dotnet/Pe.Shared.HostContracts/`, `dotnet/Pe.App/` |
| `w0-b2` | 0.1 | `Pe.Tools` | `ts/packages/host-contracts/{package.json,src/service-credentials.ts,src/service-identity.ts,src/vendor/pe-service.ts,src/vendor/pe-service-host.ts,tests/service-write.test.ts}`, `ts/apps/host/src/host-lifecycle.ts`, `ts/apps/host/tests/{diagnostic,host-binding}.test.ts`, `ts/packages/browser/tests/acceptance.test.ts`, `ts/tests/journey-fixtures/jv7-launch.ts`, `ts/tests/repo-guards/src/credential-reveal.guard.test.ts`, `ts/vite.config.ts` | `T-W0-B` (TS half): `diagnostic.test.ts` redaction + `host-binding.test.ts` + `service-write.test.ts` green, zero `vendor/pe-service*.ts` | `ts/packages/host-contracts/src`, `ts/apps/host/src` |
| `w0-c` | 0.1 | `Pe.Tools` | `ts/apps/host/src/page-export.ts`, `ts/apps/host/tests/page-export.test.ts` | `T-W0-C`: `page-export.test.ts` + `snowdon-acceptance.test.ts` + `kept-pod-discovery.test.ts` green + health count `<= 8` | `ts/apps/host/src/page-export.ts` |
| `w0-d` | 0.2 *(after `w0-b2`)* | `Pe.Tools` | 16 workspace `package.json` manifests, `ts/packages/runtime/package.json`, `ts/pnpm-workspace.yaml`, `ts/pnpm-lock.yaml`, `ts/apps/host/tests/{websocket-lifetime.test.ts,fans/fans-native.fixture.ts,fans/fans-work-fixture.ts}` (+ any compiler-proven Effect 4.2 fixes) | `T-W0-D` + `J-W0-SEA`: frozen install + `pnpm verify` + `build:payload` + `Pe.Host.exe --no-revit` `/health` + Alchemy `domain.mjs` probe green | `ts/apps/host/src`, `ts/packages/` |
| `w0-b-guards` | 0.2 *(after `w0-b1`+`w0-b2`)* | `Pe.Tools` | `ts/tests/repo-guards/src/{sdk-state-census.ts,sdk-state.guard.test.ts,sdk-state.baseline.json,health.baseline.json}` | `T-W0-B` ratchet: repo guards reject reintroduced vendored SDK client copies | `ts/tests/repo-guards/src` |

Wave: 1 w1-1a-sdk-bridge w1-1b-cswin32 w1-1c-msi-text w1-1d-nuget-ver w1-1e-sln-trx w1-2-sdk-publish w1-3a-bind-ops w1-3b-ts-cutover w1-3c-delete-ws
Wave-Status: 1 PENDING
Estimate: w1-1a-sdk-bridge 10h 850L +
Estimate: w1-1b-cswin32 5h 400L -
Estimate: w1-1c-msi-text 1.5h 60L +
Estimate: w1-1d-nuget-ver 2.5h 120L -
Estimate: w1-1e-sln-trx 4h 150L -
Estimate: w1-2-sdk-publish 1.5h 0L 0
Estimate: w1-3a-bind-ops 3.5h 200L +
Estimate: w1-3b-ts-cutover 7h 450L +
Estimate: w1-3c-delete-ws 4h 3500L -

| Slice | Stage | Repo | Disjoint File Set | Falsifier (`ROWS.md`) | Observed Paths |
|---|---|---|---|---|---|
| `w1-1a-sdk-bridge` | 1.1 | `Pe.Revit.Sdk` | `Pe.Revit.Loader/{OpAttempt,OpReceipt,ProductOperations,BridgeWire,JournalEvents}.cs`, `Pe.Revit.Bridge/{BridgeHttpServer,BridgeApplication,DocRoutes,StatusRoutes}.cs`, `Pe.Revit.Cli/{OpCommand,BridgeClient}.cs`, `Pe.Revit.Loader.Tests/*` | SDK bridge deterministic tests: `touched`/`evidence`, 16 MiB body stream, `/events?afterSeq=N` SSE + reconnect | `source/Pe.Revit.Bridge`, `source/Pe.Revit.Loader` |
| `w1-1b-cswin32` | 1.1 | `Pe.Revit.Sdk` | `Pe.Revit.Seat.{Badges,Worker,Automation}/*`, `Pe.Revit.SessionCensus/{ProcessFacts,RevitProcess}.cs` + 4 `.csproj` *(keep `DialogFacts.cs` P/Invokes isolated from standalone `Pe.Revit.Bridge.csproj`)* | `T-W1-HYGIENE` (CsWin32): Seat/Census builds + tests green | `source/Pe.Revit.Seat.*`, `source/Pe.Revit.SessionCensus` |
| `w1-1c-msi-text` | 1.1 | `Pe.Revit.Sdk` | `Pe.Revit.Cli/{MsiCommand,ProductManifest}.cs` + tests | `T-W1-HYGIENE` (MSI manifest text) | `source/Pe.Revit.Cli/MsiCommand.cs` |
| `w1-1d-nuget-ver` | 1.1 | `Pe.Revit.Sdk` | `Pe.Revit.Cli/{Kernel,SdkCommand,UpdateCommand,SdkFeed,RepoContext}.cs`, `Pe.Revit.Cli.csproj` | `T-W1-HYGIENE` (`NuGet.Versioning` prerelease/casing parity tests) | `source/Pe.Revit.Cli` |
| `w1-1e-sln-trx` | 1.1 | `Pe.Revit.Sdk` | `Pe.Revit.Cli/{Commands,CodeCommand,TestCommand,DepsCommand}.cs`, `Pe.Revit.Cli.csproj` | `T-W1-HYGIENE` (`vs-solutionpersistence` + TRX summary tests) | `source/Pe.Revit.Cli` |
| `w1-2-sdk-publish` | 1.2 | `Pe.Revit.Sdk` | Merge 1A–1E, emit `clients/ts/generated/pe-revit-contract.ts`, test + pack + publish `0.1.0-beta.237` to local feed | SDK full deterministic suite + feed packages verified | `clients/ts`, `source/` |
| `w1-3a-bind-ops` | 1.3 | `Pe.Tools` | `pe-revit sdk adopt 0.1.0-beta.237`, `dotnet/Pe.Revit.Global/Services/Host/SdkOperations.cs` (iterate `OpRegistry.All`), `ts/packages/host-contracts` contract sync | All 104 ops registered & callable via SDK `/op/run` | `dotnet/Pe.Revit.Global/Services/Host/SdkOperations.cs` |
| `w1-3b-ts-cutover` | 1.4 | `Pe.Tools` | `ts/apps/host/src/{bridge,bridge-inventory,action-dispatch}.ts`, `ts/packages/host-internal/src/bridge.ts` | `RevitBridgeLive` passes host bridge tests over SDK HTTP+SSE | `ts/apps/host/src/bridge.ts` |
| `w1-3c-delete-ws` | 1.5 | `Pe.Tools` | Delete 11 C# WS bridge files + 4 C# WS tests + `bridge-admission.ts` + `host-internal/src/dispatch.ts` + `bridge-protocol.ts` + 7 TS WS tests; rewire `AppCore.cs`, `Runtime.cs`, `CmdPeTools.cs`, `CmdProductLaunch.cs` | `T-W1-BRIDGE-DEL` + `J-W1-REVIT-DOOR` (live controlled Revit dev session) | `dotnet/Pe.App`, `dotnet/Pe.Revit.Global`, `ts/apps/host/src` |

## Deletion criteria

- Delete `docs/features/substrate/MAP.md` after Wave 1 closes and the final `pulse.py` runs (promoting any `Tried & rejected` findings into `docs/features/substrate/LEDGER.md`).
- Wave 0 closes only when `dotnet/Toon/`, `vendor/pe-service.ts`, `vendor/pe-service-host.ts`, and `Vendor/PeServiceDiscovery.cs` are deleted, `effect@4.2.0` passes `pnpm verify` + `J-W0-SEA`, and zero vendored SDK client copies remain.
- Wave 1 closes only when `BridgeAgent.cs`, `BridgeConnectionSupervisor.cs`, `/api/bridge`, `bridge-admission.ts`, `dispatch.ts`, and `bridge-protocol.ts` are deleted AND `J-W1-REVIT-DOOR` is stamped `PROVEN` in a controlled Revit dev session.

## Risk tier per surface

- **High-Stakes Triad (require non-author `purger` review before landing):**
  - `W0-B2` (`wrapToken` `Secret` redaction boundary — credential safety)
  - `W0-B1` (`Pe.Revit.Client` + `Pe.Revit.Loader` coexistence in desktop payload — installed surface)
  - `W0-D` (`Pe.Host.exe` SEA boot on `effect@4.2.0` — installed surface)
  - `W1-1A`, `W1-3A`, `W1-3B`, `W1-3C` (public SDK receipt contract, Revit write custody, and parallel bridge deletion)
- **Routine (post-merge tip scour by `purger`):**
  - `W0-DOCS`, `W0-A`, `W0-C`, `W0-B-GUARDS`, `W1-1B..1E`

## Decision log

- **2026-12-06 (owner):** Approved stance (`>=50%` Neon, `~50%` Sol, selective Opus; no Muse/Astra), autonomous horizon through Wave 0 + Wave 1 (pause before Wave 2 UI), and background fix track for any pre-existing `base.sha` reds.
- **2026-12-06 (plan verification):** Confirmed `Pe.Tools` `03f97e8b` already pins SDK `0.1.0-beta.236` and already ships `@pe/revit-client` + `Pe.Revit.Client` (no Wave 0 SDK publish needed; 3 remaining vendored copies = 1,462L). Pinned `W0-D` to `effect@4.2.0` (proven with Alchemy `2.0.0-beta.88`; avoids pnpm 11's 1-day release-age gate on `4.2.1`). Dropped Wave 1 `PEReader`/`PEHeaders` hygiene item (already landed in `Pe.Revit.Sdk` `023f2de2`). Chose 16 MiB streaming loopback HTTP + artifact refs + `/events?afterSeq=N` SSE over `StreamJsonRpc`/Named Pipes to preserve zero-NuGet standalone `Pe.Revit.Bridge.dll` across `net48` + `net8.0`.
