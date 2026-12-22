# Pe.Tools Product Architecture

## Status

This is the repo-level orientation for how Pe.Tools product surfaces connect and how they should converge. It is intentionally target-oriented: it records the direction the repo is moving toward without pretending every package already has that final shape.

[ADR 0067](adr/0067-sqlite-substrate-and-t3-plugin-host.md) (amended by [ADR 0068](adr/0068-post-foundation-refinements.md)) supersedes layers 2–5 of [ADR 0066](adr/0066-architecture-floor-and-alchemy-cutover.md) and sets the standing foundational target while preserving **100% of MEP product capabilities** (`Fans`, `Ducts`, `Duct-Systems`, `Takeoffs/Space/Partition/RHVAC`, `Family Foundry`, `Pods`, `One Find`, shared Human+Pea `Work`, History `?at=`, `revit.js`, `teach*`, `host-world`/TLA+, and `@pe/browser`):

- **Completed:** Waves 0–1 (`arch-floor-20261206`), Wave 2 (`one-surface-20261208`: `Pe.Revit.Ui` and WPF palettes/windows retired, pre-warmed WebView2 `One Find`, `Pe.Aps` sole OAuth owner), `foundation-floor-20261208` (`a7745b327`: DA & legacy `Pe.App` commands retired, CodeMirror 6 JSON editor, `pe.db` + `cache.db`, Route-Kernel retired onto plain TanStack routes + `useWork()` + `/feed?after=<seq>`, `pe-plugin.mjs` + `p3`), `foundation-closeout-20261209` (single-server `p3` + Aperture Gateway + shared-Node zero-SEA MSI proved in Windows Sandbox), `@pe/ui` hybrid tactile base ([ADR 0070](adr/0070-hybrid-tactile-ui-base.md)), Stage 3 stateless reads / real-scope Work / 7-axis `StateCell` / active `<WorkRoute>` ([ADR 0071](adr/0071-stateless-reads-real-scope-work-and-active-work-route.md)), the opinionated unit-test purge (−99.7K mocked test LOC), and `portable-host-core-20261212` ([ADR 0072](adr/0072-portable-effect-host-core.md), closed at `65e11201c`; receipts in [docs/features/host/LEDGER.md](features/host/LEDGER.md)):
  1. **Portable core behind 5 ports:** zero-Node `@pe/host-core` (`ts/packages/host-core`) sits behind 5 narrow Effect v4 ports (`AuthorityDb`/`CacheDb`, `BlobStore`, `ContentStore`, `RevitTransport`, `PrincipalVerifier`/`Credentials`) plus Effect built-ins (`Clock`/`Tracer`). The thin local desktop shell (`ts/apps/host`) adds `@pe/browser`, the Revit web scrapers and other desktop-only tools through the `HostContributions` extension seam. Work storage has one owner (`work-rows.ts`), and `RevitRead.native` requires a compile-time `NativeVia<K>`.
  2. **4 mechanical portability gates in `pnpm --dir ts verify`:** zero-Node `tsc` over core; 12 Rolldown `platform: neutral` `workerd` bundles (core, its subpaths, and all 5 product host packages); a two-instance concurrent in-process harness on `InMemoryTestLayer` with poisoned loopback `fetch`; Drizzle-only access, zero-OS-paths `home_write` `CHECK`, and a DO-SQLite typecheck.
  3. **Honest census:** net production LOC moved `185,579 → 183,585` (−1,994) against `fc18defb3`. The original −40K target double-counted several clusters, and keeping data-integrity invariants and zero-mock witnesses took priority over line-cutting.

Use local package docs for implementation rules, `docs/features/` for feature intent, and `BUILD.md` for build, package, runtime, and Revit proof lanes.

## Product thesis

Pe.Tools makes Revit documents expose a compact, typed, inspectable, queryable, and actionable data layer — and pairs **rich deterministic MEP tools** (where Pea does the dirty prep work and the engineer makes design decisions with per-author Work undo) with **Pods** (shareable, editable user-built add-in folders).

The desired shape is:

- Revit-facing libraries own document meaning and exact geometric/physics witnesses.
- Product shells own process/session/lifecycle concerns.
- Public operations, scripts, ribbon commands, CLIs, and UI pages are adapters over shared libraries.
- Default document exposure stays shallow and bounded; deeper detail, joins, projections, and mutation are explicit and explicitly targeted by session.
- **Two separate histories** support Git-like branching/sidings and future cloud sync: **Design Intent** (portable canonical JSON `Work` commits) and **Witnessed Model State** (immutable content-addressed element digests and `GPK1` geometry packs).

## Surface map

| Surface                   | Current home                                                                                                                                      | Current role                                                                                                                                                                                      | Target posture                                                                                                                                                                                                                                    |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Desktop Revit add-in      | `dotnet/Pe.App/AppCore.cs`, `dotnet/Pe.App/ButtonRegistry.cs`, `dotnet/Pe.Revit.WebView/`                                                         | Thin desktop shell inside Revit 2025/2026 (`net8.0-windows`) hosting pre-warmed WebView2 `One Find` + local fast-verb door; Revit 2023/2024 (`net48`) run browser-only over the SDK bridge.        | Thin desktop shell over shared Revit-side runtime and feature libraries; pre-Pea commands (`AutoTag`, `CmdTapMaker`, `CmdMep2040`, `Benchmarks`) retired or moved to Firm Drive Pods ([ADR 0067](adr/0067-sqlite-substrate-and-t3-plugin-host.md)). |
| Host runtime              | `ts/apps/host/src/plugin.ts`, `ts/apps/host/src/call-route.ts`                                                       | The T3 server loads the Pe host plugin from source or its installed bundle (`pe-plugin.mjs`). The plugin owns `pe.db`, `cache.db`, `ActionJournal`, `Work`, `/feed`, and Pod serving.                             | Single-server `t3-pe` MSI entrypoint runtime-loading `pe-plugin.mjs` over `http`/`ws` with real Pea run identity (`mintT3RunContext()`), typed Drizzle queries over lean `pe.db`/`cache.db`, and T3 owning Tailscale/Guest Share/Pairing/Providers. |
| Host contracts            | `dotnet/Pe.Shared.HostContracts/Operations/`, `dotnet/Pe.Revit.SettingsRuntime/`, `ts/packages/host-contracts/`                                   | Self-registering C# `[Op]` catalog emitted at build to `generated/` (`native-effect.generated.ts` deleted); `Pe.Revit.SettingsRuntime` serves live Revit-backed `settings.schema` & `[FieldOptions]`. | Single C# op catalog (`Pe.Shared.HostContracts`) + live `Pe.Revit.SettingsRuntime` for Settings/FF/Schedule schemas ([ADR 0068](adr/0068-post-foundation-refinements.md)); Agent wire contracts live under `@pe/host-contracts/agent`.                  |
| Revit door                | `Pe.Revit.Sdk` loopback HTTP + SSE (`Pe.Revit.Client`, `@pe/revit-client`)                                                                        | Unified SDK loopback HTTP + SSE door carrying native `OpAttempt` + `AttemptSaveEvidence` + `touched` IDs and `SeatWire.Capture`.                                                                  | Sole Revit bridge (parallel WebSocket bridge retired). Zero SQLite inside `Revit.exe`; `SyncDigestStore` keeps bounded local snapshots with in-memory timestamps off the Revit thread.                                                            |
| Document data language    | `dotnet/Pe.Shared.RevitData/`                                                                                                                     | Portable, Revit-assembly-free DTOs and portable domain logic (`DuctHealth`, `AshraeTables`, `FamilyModelValidator`, digest/handle contracts).                                                     | Deepest shared contract and portable domain-math language.                                                                                                                                                                                        |
| Live document collectors  | `dotnet/Pe.Revit.DocumentData/`                                                                                                                   | Reads Revit API/session/document facts into `Pe.Shared.RevitData` contracts with budgets, handles, provenance, and diagnostics.                                                                   | Deepest live-document collection authority; reusable from host operations, scripts, and tests.                                                                                                                                                    |
| Revit shared runtime      | `dotnet/Pe.Revit.Global/`                                                                                                                         | Internal shared Revit-side building blocks: `DocShadow` RAM cache, host dispatch, APS parameter cache, reusable MEP helpers.                                                                      | Keep `DocShadow` RAM cache and bounded `SyncDigestStore` snapshots (avoiding unbounded Revit-thread journal reads).                                                                                                                               |
| Settings and profiles     | `dotnet/Pe.Shared.StorageRuntime/`, `ts/apps/host/src/settings.ts`, `ts/apps/host/src/tiered-settings.ts`                                         | Authored `Settings/*.json` and Pod files stay files in content homes (ADR 0037); host validates with Ajv, writes with expected-SHA CAS, and records undo in `pe.db` (`home_write`).               | Keep atomic file-SHA + `pe.db` `home_write` undo for Settings (do not force `useWork()` over external files; [ADR 0068](adr/0068-post-foundation-refinements.md)); Pods keep `useWork()`; CodeMirror 6 is the shared JSON/code editor.          |
| Scripting                 | `dotnet/Pe.Shared.Scripting/`, `dotnet/Pe.Revit.Scripting/`                                                                                       | Captured Pod source, compilation, execution, workspace bootstrap and artifacts. Scripts own native transactions (ADR 0077).                                                                  | Primary Pea exploration and mutation path; `document-marks.ts` handles read invalidation without a duplicate queue engine.                                                                                                                        |
| Pea operator & web shell  | `ts/apps/pea/`, `ts/apps/web/`, `ts/packages/ui/`, `ts/packages/mcps/`                                                                           | Edge PWA + slim `Pe.Host.Tray` + MSI installer + bare `/find` WebView2 + `R4Frame` MEP desk (`Fans`, `Ducts`, `Takeoffs`, `Family Foundry`, `Pods`, `teach*`, `revit.js`, `three@^0.186.1` scene) embedding `/_t3/?embed=pea` + `@pe/browser`. | Pe `R4Frame` (Spine + Whole-Desk, Sentence Line, plain TanStack Router + `useWork()` over `/feed?after=<seq>`) embedding `/_t3/?embed=pea` + `[Full T3 ↗]` (`McpAppFrame` deferred); `@pe/ui` owns the UI primitives; zero implicit session/selection chips. |
| Dev and proof tooling     | SDK `pe-revit`, `ts/package.json`, `tools/`, `ts/tools/host-world/`, `ts/tools/kernel-tla/`, `@pe/browser`, `BUILD.md`                             | SDK `pe-revit` owns source linking, Revit proof lanes, and execution-loop mechanics. `@pe/browser` provides typed, scriptable CDP dev automation. `host-world` + TLA+ model and visualize kernel invariants. | Keep `@pe/browser`, `host-world`, TLA+ models, and real safety guards. Fold mechanical ratchet guards into oxlint rules. The `HostWorld` approval scenario predates [ADR 0077](adr/0077-shared-capabilities-after-admission.md).                                                                                                                          |
| Design Automation (parked) | Retired from active tree (deletion commit recorded in [host ledger](features/host/LEDGER.md))                                                     | Former interim `Pe.Dev.RevitAutomation` / `Pe.Dev.Cli` / APS DA adapter with no live product caller.                                                                                              | Parked out of tree until product demand justifies a sibling headless shell; DA-safe library separation in `Pe.Revit.*` remains good practice.                                                                                                     |

## Authority flow

### Product homes

TypeScript product meaning lives in `ts/products/<product>/{domain,web,host,contract}`, with a workspace package per runtime (ADR 0046). `ducts` owns the shared duct rules and the standalone friction calculator. `duct-systems` owns network health and repair. `fans` owns fan calcs and complete-claim writes. `rooms` owns room/takeoff workflows. Domain owns pure rules. Web and host are adapters, and contract owns published schemas and product-supplied Pea guide text.

Dependencies point down from web or host to domain to contract. Products consume declared shared-base exports at the same or a lower layer. Peers meet only through contracts, which any layer may import. Generated registration binds products to the host, web and Pea. As the SQLite + plain-router target lands ([ADR 0067](adr/0067-sqlite-substrate-and-t3-plugin-host.md)), each product stays compiled-in and ergonomic, replacing bespoke Route-Kernel plumbing with plain TanStack file routes + `useWork(binding, tool)` + direct Base UI / TanStack Table / CodeMirror 6 primitives.

The durable direction is library authority first, adapter surfaces second:

```text
Operators / Pea / Web PWA / Revit WebView2 (/find) / Pods / @pe/browser
  -> t3-pe single server (T3 Core: /ws, /mcp, /_t3/*, Tailscale, Pairing + Pe Plugin: /pe/*, /feed, /work/*, /pages/*, /pe/mcp)
  -> Local Drizzle node:sqlite (pe.db FULL + lean cache.db NORMAL) + Immutable SHA-256 CAS
  -> Pe.Revit.Sdk loopback HTTP + SSE door (OpAttempt + AttemptSaveEvidence)
  -> Pe.Shared.* contracts and Pe.Revit.* / feature libraries (DocShadow RAM + immutable local spool)
  -> Revit Document / UIApplication session / APS / authored content homes (Pods, Settings)
```

For desktop Revit:

```text
Pe.App startup
  -> Revit ribbon, document/session events, pre-warmed WebView2 One Find (2025/2026)
  -> HostRuntime.Initialize(...) and SDK door supervision
  -> shared Revit-side runtime, DocShadow RAM cache, immutable spool writers, and feature modules
```

### Runtime ownership

Execution stays within one checkout or one installation. Dev CLI, host/web and Revit must prove the same checkout; installed adapters must prove the same canonical installation. Module location and SDK payload provenance establish ownership. Environment values, explicit session selectors, URLs and reachable ports cannot override it. Unknown or foreign owners refuse bridge registration and execution before dispatch. Read-only machine diagnostics can display other runtimes without authorizing them.

Every non-WebView operation call requires an explicit session/document target — never an implicit default session or composer selection chip. Only the in-Revit WebView (`One Find` / dockable pane) may default to its hosting Revit session.

The SDK owns session execution eligibility and adoption. A normal user-opened installed Revit remains eligible when the SDK independently proves the successfully loaded payload's installation owner. Pe.Tools projects the SDK's verdict rather than deriving permission from custody, a session-list row or bridge readiness. Installed updates must refuse affected dev sessions rather than treat them as an installed fleet. Checkout HR remains within its checkout.

Browser ownership persists in the page's module graph. `hostFetch` and EventSource carry that identity through Vite and host request admission, so a reused port cannot redirect a stale page into another runtime. Machine's `runtimeMatch` feeds the existing version chip. Owner match and payload freshness remain separate facts; disconnected, refused and unknown evidence cannot display as verified. The source seams are [service-identity.ts](../ts/packages/host-contracts/src/service-identity.ts), [request-identity.ts](../ts/apps/host/src/request-identity.ts) and [runtime.ts](../ts/packages/web-kernel/src/host/runtime.ts). [BUILD.md](BUILD.md#shared-service-primitive-and-explicit-lifecycle) owns launcher, lifecycle and proof-lane decisions; the [host ledger](features/host/LEDGER.md) owns the ruling and remaining acceptance.

### Host kernel laws

Host invariants are enforced at the lowest durable level (SQLite `CHECK` constraints and transactions in `pe.db`, compile-time TypeScript/Effect boundaries, repo guards in [ts/tests/repo-guards/src/](../ts/tests/repo-guards/src/), real boundary harnesses in [ts/apps/host/tests/](../ts/apps/host/tests/), and live Revit/Chromium drives). Do not add mocked unit tests for kernel laws.

| Law | Enforcing seam | Real proof harness |
|---|---|---|
| **A mount that asks the registry is admitted by its declaration.** `requireHostMount`, `requirePeMount`, and `hostDoor` refuse undeclared or wrong-kind mounts (`Reading`, `Act`, `Command`, `File`). | [command-registry.ts](../ts/apps/host/src/command-registry.ts) | [boundary.test.ts](../ts/apps/host/tests/boundary.test.ts), [action-authority.guard.test.ts](../ts/tests/repo-guards/src/action-authority.guard.test.ts) |
| **A Pea write is fenced by the host and requires explicit session targeting.** `writeAct` binds a Pea write to the `OpenFence` of that caller's last read of the `DocumentKey`; non-WebView calls refuse implicit sessions. | [read-fences.ts](../ts/apps/host/src/read-fences.ts), [target.ts](../ts/packages/host-contracts/src/agent/target.ts) | [instances-credential-boundary.test.ts](../ts/apps/host/tests/instances-credential-boundary.test.ts), Gate 3 two-instance harness ([ADR 0072](adr/0072-portable-effect-host-core.md)) |
| **Durable commands and Work retirement live in `pe.db`.** SQLite `CHECK` constraints enforce [ADR 0050](adr/0050-workflow-owns-durable-commands.md) open-outcome physics (`evidenceSha` requires verified native wire evidence) and portable logical home coordinates. | [pe-db.schema.ts](../ts/packages/host-internal/src/sqlite/pe-db.schema.ts), [action-journal.ts](../ts/apps/host/src/action-journal.ts) | [pe-db-crash-loop.test.ts](../ts/apps/host/tests/pe-db-crash-loop.test.ts), [history-wal-crash.test.ts](../ts/apps/host/tests/history-wal-crash.test.ts) |
| **Stateless reads declare canonical `FeedDep`s.** Every leaf declares `dep(args)` or `"immutable"`, and every invalidating fact carries a canonical `dep` from `@pe/host-contracts`. | [door.ts](../ts/apps/host/src/reads/door.ts) | [leaf-deps.guard.test.ts](../ts/tests/repo-guards/src/leaf-deps.guard.test.ts), [feed-dep-publishers.guard.test.ts](../ts/tests/repo-guards/src/feed-dep-publishers.guard.test.ts) |
| **Single-owner Place and real-scope Work.** `WorkScope` is closed to `document` or `file`; the host Place record is the sole writable Place store ([ADR 0071](adr/0071-stateless-reads-real-scope-work-and-active-work-route.md)). | [route-state.ts](../ts/packages/host-contracts/src/agent/route-state.ts) | [address-writes.guard.test.ts](../ts/tests/repo-guards/src/address-writes.guard.test.ts), Chromium `boot-smoke.ts` |

### Shell publication

[`ShellCut`](../ts/packages/host-contracts/src/agent/shell-state.ts) carries the feed sequence `seq` and frames for Machine, Inventory, Places, Work, and Runs. Each frame carries its own basis `{ incarnation, epoch, rev }`. A committed shell act returns a single basis in `bases`. The [host shell](../ts/apps/host/src/shell-state.ts) holds the native-write open-document fence, the Save As hold, and idempotent tab and unread marks.

## Document data ladder

Use this ladder when deciding how deep a Revit document surface should be:

| Layer             | Purpose                                                                               | Default posture                                      |
| ----------------- | ------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| Context           | Orient to active document, active view, selection, browser location, visible summary. | Cheap default.                                       |
| Catalog           | Inventory nouns such as families, schedules, sheets, views, parameters, panels.       | Cheap/bounded default.                               |
| Detail            | Inspect one known handle, row, sheet anchor, element, or document object.             | Requires explicit target.                            |
| Relation / matrix | Join facts such as family/type/instance/parameter/schedule/sheet coverage.            | Requires explicit request, filters, and budgets.     |
| Projection        | Shape data for UI pages, CSV, artifacts, profile fragments, or reports.               | Target-shaped and provenance-aware.                  |
| Apply             | Write compatible authored or captured state back into Revit.                          | Explicit mutation, usually after script-first proof. |

`Context` and `Catalog` are the shallow defaults. Everything deeper should carry handles, filters, budgets, provenance, diagnostics, or an authored spec.

## Hand-authored profile authoring target

Hand-authored settings, Pods, and feature profiles remain pleasant to write both in normal editors (LSP autocomplete, hover, examples, fast feedback) and inside Pe's UI via **CodeMirror 6** (syntax highlighting, JSON Schema diagnostics, atomic file-SHA saves with `pe.db` `home_write` undo for Settings, and `useWork()` for Pods).

`dotnet/Pe.Shared.HostContracts/Operations/` owns operation metadata and `[FieldOptions]` bindings (with generated TS/schemas emitted at build to `generated/` rather than checked into git), while `dotnet/Pe.Revit.SettingsRuntime/` remains the live owner of Revit-backed Settings/Family Foundry/Schedule JSON Schemas (`settings.schema`; [ADR 0068](adr/0068-post-foundation-refinements.md)). The [host settings service](../ts/apps/host/src/settings.ts) validates composed settings with Ajv.

## Code sharing target

- Neutral shared packages (`Pe.Shared.*`) define portable product contracts, identity, storage, scripting primitives, and host operation shapes.
- Revit-side packages (`Pe.Revit.*`) translate those contracts to and from Revit API behavior.
- `Pe.Revit.DocumentData` is the main live-document collector layer; `Pe.Shared.RevitData` is the portable document-data and domain-math language.
- `Pe.Revit.Global` holds shared document-owned helpers, `DocShadow` RAM cache, and session infrastructure without absorbing feature policy prematurely.
- Feature packages (`Pe.Revit.FamilyFoundry`, `Pe.Revit.Space`, `Pe.Revit.Takeoff`, `Pe.Revit.Partition`, `Pe.Revit.Placement`) stay clean, script-friendly libraries rather than collapsing into `Pe.Revit.Sdk`.
- Host operations wrap stable, repeated product capabilities; scripts remain the escape hatch for exploration, one-off joins, and early mutation shapes.
- Local caches (`cache.db` + immutable SHA-256 CAS objects) keep 3D geometry and element digest reads fast for Pea and ready for future cloud synchronization.

## Decision rules

Spatial geometry belongs to one operation. `Pe.Revit.Space.SpaceWorld` retains only change metadata between calls; query callers pass one `World` through related reads. `LinkedGeometryStore` reuses uncropped element geometry in bounded `GPK1` disk packs in source coordinates with conservative invalidation and native tripwire sampling. Saved, unchanged host geometry can also be reused; unsaved changes and active transactions require native capture. Browser scene retention remains separately bounded. The [spatial ledger](features/spatial/LEDGER.md) records the memory policy and proof limits.

1. **Libraries own semantics.** Host operations, Pea, scripts, ribbon commands, CLIs, and UI pages are adapters unless they are explicitly defining a contract.
2. **Public host API means operation contracts.** The self-registering `[Op]` catalog (served from `GET /ops`, called over `POST /call`), request/response DTOs, operation metadata, and blessed client methods are public-facing.
3. **Keep document-owned and session-owned behavior separate.** If behavior only needs `Document` / `FamilyDocument`, prefer document-centric helpers. If it needs active/open UI state, keep it near `UIApplication`, `DocumentManager`, or session services.
4. **Explicit session targeting everywhere outside in-Revit WebView.** Never silently default a session or inject implicit Revit selection chips into the chat composer.
5. **Do not collapse proof lanes.** Build/runtime/proof claims belong to `BUILD.md`; compile, artifact, deterministic, fresh, attached, session, and installed behavior are different authorities, and a Revit-backed claim also names the session's custody (ADR 0008).
6. **Make mutation script-first.** Let Pea and developers prove awkward Revit mutation through scripts, readback and artifacts before freezing a host operation or generic apply API.
7. **Keep Pea out of repo-source posture.** Pea is the deployed operator workbench. SDK `pe-revit` and repo docs own source, build, dev-session, and architecture workflows.
8. **Keep web/protocol shells thin.** Do not reimplement transcript, composer, thread lists, providers, pairing, or remote sharing when T3 owns them; keep Pe focused on Revit authority, shared `Work`, deterministic MEP tools, and Pods.
9. **Keep hand-authored profiles editor-friendly.** Settings/profile schema changes preserve LSP autocomplete, examples, and validation feedback in external editors and in CodeMirror 6.
10. **Prefer bounded projections over bespoke audit sprawl.** Add compact joins, SQLite indexes, budgets, and diagnostics before creating one-off domain endpoints.

## Non-goals

This document is not:

- a build/runbook replacement for `BUILD.md`,
- a NuGet/public support matrix for every package,
- an exhaustive taxonomy of every entrypoint and process,
- or package-local implementation guidance.

When this document and a package-local `AGENTS.md` disagree about implementation detail, prefer the package-local doc and update this document only if the product boundary changed.

## Critical Entry Points

- `dotnet/Pe.App/AppCore.cs` - desktop Revit payload startup, SDK door bootstrap, ribbon initialization, pre-warmed WebView2 `One Find`.
- `dotnet/Pe.App/ButtonRegistry.cs` - top-level desktop command and ribbon exposure.
- `ts/apps/host/src/plugin.ts` - Pe HTTP/RPC, service claim, and shutdown within the T3 server.
- `ts/apps/pea/` - TypeScript Pea CLI/runtime surface. `pea host` and `pea script` are the operator surface; `pea --prompt` runs one headless Pea turn for black-box product probes.
- `dotnet/Pe.Shared.StorageRuntime/` - C# storage roots, atomic `StoredFile` handoff, and runtime state/output/log files.
- `dotnet/Pe.Revit.Global/` - document-owned Revit helpers, `DocShadow` RAM cache, and APS contracts.
- `dotnet/Pe.Revit/Extensions/` - strong primitives such as `FamilyDocument`, value coercion helpers, formula helpers, and parameter lookup helpers.
- `dotnet/Pe.Revit.FamilyFoundry/OperationProcessor.cs` - main Family Foundry execution orchestrator; intent and decisions in `docs/features/family/LEDGER.md`.
