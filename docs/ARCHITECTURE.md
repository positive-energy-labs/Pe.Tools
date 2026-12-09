# Pe.Tools Product Architecture

## Status

This is the repo-level orientation for how Pe.Tools product surfaces connect and how they should converge. It is intentionally target-oriented: it records the direction the repo is moving toward without pretending every package already has that final shape.

[ADR 0067](adr/0067-sqlite-substrate-and-t3-plugin-host.md) (amended by [ADR 0068](adr/0068-post-foundation-refinements.md)) supersedes layers 2–5 of [ADR 0066](adr/0066-architecture-floor-and-alchemy-cutover.md) and sets the standing foundational target while preserving **100% of MEP product capabilities** (`Fans`, `Ducts`, `Duct-Systems`, `Takeoffs/Space/Partition/RHVAC`, `Family Foundry`, `Pods`, `One Find`, shared Human+Pea `Work`, History `?at=`, `revit.js`, `teach*`, `host-world`/TLA+, and `@pe/browser`):

- **Completed:** Waves 0–1 (`arch-floor-20261206`), Wave 2 (`one-surface-20261208`: `Pe.Revit.Ui` and WPF palettes/windows retired, pre-warmed WebView2 `One Find`, `Pe.Aps` sole OAuth owner), and `foundation-floor-20261208` Waves 0–3 (`a7745b327`: DA & legacy `Pe.App` commands retired, CodeMirror 6 JSON editor & lean `/design-system` swatch shipped, `pe.db` + `cache.db` readings live, 190 Route-Kernel files deleted onto plain TanStack routes + `useWork()` + `/feed?after=<seq>`, `host/src/engine/*` & `web/src/{chat,workbench}/*` retired onto `pe-plugin.mjs` + `t3code-pe`).
- **Active target (`foundation-closeout-20261209` in [docs/features/substrate/MAP.md](features/substrate/MAP.md)):**
  1. **Ship real single-server Pea (`Wave A`):** auto-inject `/pe/mcp` into T3 sessions with real Pea run identity (`mintT3RunContext()`), fix `/mcp` vs `/pe/mcp` and 4-role `t3code-pe` auth with zero-click local `desktop-bootstrap`, add the first-class **Aperture Gateway** onboarding & MCP lane (leaving standard providers and user MCPs untouched in T3), and ship shared-`node.exe` zero-SEA `t3-pe` + `pe-plugin.mjs` in the Windows MSI (`McpAppFrame` inline cards deferred until Full T3 / remote Mac).
  2. **Make SQLite honest & restore guards (`Wave B`):** prune unwired `cache.db` / shadow tables and port live queries to `drizzle-orm/node-sqlite`, enforce real native SDK `evidenceSha`, fix `SyncDigestStore.cs` Revit-thread reads, restore `design-guard.test.ts`, and benchmark History (`?at=`) on SQLite.
  3. **Craft-preserving `@pe/kit` distillation & surgical floor (`Wave C`):** distill `@pe/kit` (`17.5K → ~8–10K`) onto Tailwind/Base UI/TanStack while keeping `StateCell`, `WriteAction`, `teach*`, `attention`, CodeMirror 6, and `base.css` tokens; drop middle Desk sidebar; trim `scene/` wrappers/memory ledger (keeping `three@^0.186.1` `BatchedMesh` & bent-polygon cuts); retire `DrawContext`; collapse triple `/pe/*` routing and `agent-contracts` ↔ `host-contracts`.

Use local package docs for implementation rules, `docs/features/` for feature intent, and `BUILD.md` for build, package, runtime, and Revit proof lanes.

## Product thesis

Pe.Tools makes Revit documents expose a compact, typed, inspectable, queryable, and actionable data layer — and pairs **rich deterministic MEP tools** (where Pea does the dirty prep work and the engineer makes design decisions with one shared undo) with **Pods** (shareable, editable user-built add-in folders).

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
| Host runtime              | `ts/apps/host/src/index.ts`, `ts/apps/host/src/plugin.ts`, `ts/apps/host/src/call-route.ts`                                                       | Compiled `@pe/host-plugin` (`pe-plugin.mjs`) plus standalone fallback (`Pe.Host.exe`), owning `pe.db`, `cache.db`, `ActionJournal`, `Work`, `/feed`, and Pod serving.                             | Single-server `t3-pe` MSI entrypoint runtime-loading `pe-plugin.mjs` over `http`/`ws` with real Pea run identity (`mintT3RunContext()`), typed Drizzle queries over lean `pe.db`/`cache.db`, and T3 owning Tailscale/Guest Share/Pairing/Providers. |
| Host contracts            | `dotnet/Pe.Shared.HostContracts/Operations/`, `dotnet/Pe.Revit.SettingsRuntime/`, `ts/packages/host-contracts/`                                   | Self-registering C# `[Op]` catalog emitted at build to `generated/` (`native-effect.generated.ts` deleted); `Pe.Revit.SettingsRuntime` serves live Revit-backed `settings.schema` & `[FieldOptions]`. | Single C# op catalog (`Pe.Shared.HostContracts`) + live `Pe.Revit.SettingsRuntime` for Settings/FF/Schedule schemas ([ADR 0068](adr/0068-post-foundation-refinements.md)); circular `agent-contracts` ↔ `host-contracts` merged.                  |
| Revit door                | `Pe.Revit.Sdk` loopback HTTP + SSE (`Pe.Revit.Client`, `@pe/revit-client`)                                                                        | Unified SDK loopback HTTP + SSE door carrying native `OpAttempt` + `AttemptSaveEvidence` + `touched` IDs and `SeatWire.Capture`.                                                                  | Sole Revit bridge (parallel WebSocket bridge retired). Zero SQLite inside `Revit.exe`; `SyncDigestStore` keeps bounded local snapshots with in-memory timestamps off the Revit thread.                                                            |
| Document data language    | `dotnet/Pe.Shared.RevitData/`                                                                                                                     | Portable, Revit-assembly-free DTOs and portable domain logic (`DuctHealth`, `AshraeTables`, `FamilyModelValidator`, digest/handle contracts).                                                     | Deepest shared contract and portable domain-math language.                                                                                                                                                                                        |
| Live document collectors  | `dotnet/Pe.Revit.DocumentData/`                                                                                                                   | Reads Revit API/session/document facts into `Pe.Shared.RevitData` contracts with budgets, handles, provenance, and diagnostics.                                                                   | Deepest live-document collection authority; reusable from host operations, scripts, and tests.                                                                                                                                                    |
| Revit shared runtime      | `dotnet/Pe.Revit.Global/`                                                                                                                         | Internal shared Revit-side building blocks: `DocShadow` RAM cache, host dispatch, APS parameter cache, reusable MEP helpers.                                                                      | Keep `DocShadow` RAM cache and bounded `SyncDigestStore` snapshots (avoiding unbounded Revit-thread journal reads).                                                                                                                               |
| Settings and profiles     | `dotnet/Pe.Shared.StorageRuntime/`, `ts/apps/host/src/settings.ts`, `ts/apps/host/src/tiered-settings.ts`                                         | Authored `Settings/*.json` and Pod files stay files in content homes (ADR 0037); host validates with Ajv, writes with expected-SHA CAS, and records undo in `pe.db` (`home_write`).               | Keep atomic file-SHA + `pe.db` `home_write` undo for Settings (do not force `useWork()` over external files; [ADR 0068](adr/0068-post-foundation-refinements.md)); Pods keep `useWork()`; CodeMirror 6 is the shared JSON/code editor.          |
| Scripting                 | `dotnet/Pe.Shared.Scripting/`, `dotnet/Pe.Revit.Scripting/`                                                                                       | Source normalization, policy, compile/load/execute, workspace bootstrap, artifacts, and host-owned Revit transaction boundaries.                                                                  | Primary Pea exploration and mutation path; `document-marks.ts` handles read invalidation without a duplicate queue engine.                                                                                                                        |
| Pea operator & web shell  | `ts/apps/pea/`, `ts/apps/web/`, `ts/packages/kit/`, `ts/packages/mcps/`                                                                           | Edge PWA + slim `Pe.Host.Tray` + MSI installer + bare `/find` WebView2 + `R4Frame` MEP desk (`Fans`, `Ducts`, `Takeoffs`, `Family Foundry`, `Pods`, `teach*`, `revit.js`, `three@^0.186.1` scene) embedding `/_t3/?embed=pea` + `@pe/browser`. | Pe `R4Frame` (Spine + Whole-Desk, Sentence Line, plain TanStack Router + `useWork()` over `/feed?after=<seq>`) embedding `/_t3/?embed=pea` + `[Full T3 ↗]` (`McpAppFrame` deferred); `@pe/kit` distilled to ~8–10K under `design-guard.test.ts`; zero implicit session/selection chips. |
| Dev and proof tooling     | SDK `pe-revit`, `ts/package.json`, `tools/`, `ts/tools/host-world/`, `ts/tools/kernel-tla/`, `@pe/browser`, `BUILD.md`                             | SDK `pe-revit` owns source linking, Revit proof lanes, and execution-loop mechanics. `@pe/browser` provides typed, scriptable CDP dev automation. `host-world` + TLA+ model and visualize kernel invariants. | Keep `@pe/browser`, `host-world`, TLA+ models, and real safety guards; fold mechanical ratchet guards into oxlint rules.                                                                                                                          |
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

The TS host currently enforces `Declaration -> Admission -> Journal / Demand -> Projection`. Unlike the rest of this document, this table is not a target: each row is a law that code enforces today, with the code that enforces it and the test that fails when it breaks. A rule with no failing test stays in the [host ledger](features/host/LEDGER.md) until it has one. Five rows are enforced only in part: each one states the scope a test holds and then, after "Not enforced", the scope no test holds. Line anchors are from `33794642`, except the journal and native-read-fence anchors, which are from the PU-51 sign-off branch. When [ADR 0067](adr/0067-sqlite-substrate-and-t3-plugin-host.md) moves persistence onto SQLite (`pe.db`), each surviving invariant moves into SQL `CHECK`/transaction enforcement and its row here updates in the same commit.

| Law | Enforcing code | Test that fails |
|---|---|---|
| **A mount that asks the registry is admitted by its declaration.** `requireHostMount`, `requirePeMount` and `hostDoor` take the kind the caller expects (`Reading`, `Act`, `Command`, `File`). The call refuses a mount that is undeclared, has no linked policy, or declares another kind. `File` mounts are declared and have no v1 Reading, Act or Command admission. Not enforced: nothing makes a router mount ask the registry, so a raw `HttpRouter.add` boots. The kind refusal has a failing test only in `requireHostMount`; no test hands `sealPeDoor` (behind `requirePeMount` and `hostDoor`) a wrong kind. | [command-registry.ts](../ts/apps/host/src/command-registry.ts#L86) `sealPeDoor`, [`requireHostMount`](../ts/apps/host/src/command-registry.ts#L157) | [boundary.test.ts](../ts/apps/host/tests/boundary.test.ts#L57) `:57`, `:65`, `:278`, `:295`, `:308`, `:322`; [read-contract.test.ts](../ts/apps/host/tests/read-contract.test.ts#L28) |
| **Dispatch takes its operation declaration through a port.** `DispatchPorts.nativeDispatchDeclaration` answers what an operation is. An operation with no declaration cannot dispatch against a document. | [dispatch.ts](../ts/packages/host-internal/src/dispatch.ts#L1073) | [read-fences.test.ts](../ts/apps/host/tests/read-fences.test.ts#L65) (`:107`); [native-read-sharing.test.ts](../ts/apps/host/tests/native-read-sharing.test.ts#L58) |
| **A Pea write is fenced by the host, not by the agent.** `writeAct` gives a Pea write the `OpenFence` of that caller's last read of the `DocumentKey`. A fence the client sends admits nothing, and a caller with no read is refused `read-set`. A human acts on the fence of its own admission. Not enforced: an external-MCP caller takes the same branch in code (`agentOf`), and no test fails for it. No test holds two open documents, so `openAct` matching the wrong open also passes. | [read-fences.ts](../ts/apps/host/src/read-fences.ts#L49) | [read-fences.test.ts](../ts/apps/host/tests/read-fences.test.ts#L41) `:41`, `:47`, `:58` |
| **A read is recorded only from the open a reply confirmed.** `recordRead` receives the `ranOn` act of the native reply, never the requested open. The recorder is the Effect reference `NativeReadRecorder`, not `AsyncLocalStorage`. An explicit `null` records nothing, and a write records nothing. | [dispatch.ts](../ts/packages/host-internal/src/dispatch.ts#L1215), [native-reads.ts](../ts/apps/host/src/native-reads.ts#L295), [call-route.ts](../ts/apps/host/src/call-route.ts#L1626) | [read-fences.test.ts](../ts/apps/host/tests/read-fences.test.ts#L123) `:123`, `:152`; [native-read-fence.test.ts](../ts/apps/host/tests/native-read-fence.test.ts#L77) `:77`, `:88`, `:106`; [call-pod-model.test.ts](../ts/apps/host/tests/call-pod-model.test.ts#L113) |
| **A document write names an exact act.** Dispatch refuses a write that has no `documentAct` or no resolved open, and never borrows the live fence. A document execution target carries the whole act (key and fence) or only an open reference. | [dispatch.ts](../ts/packages/host-internal/src/dispatch.ts#L1085), [target.ts](../ts/packages/agent-contracts/src/target.ts#L124) | [read-fences.test.ts](../ts/apps/host/tests/read-fences.test.ts#L65); [target.test.ts](../ts/packages/agent-contracts/tests/target.test.ts#L163) |
| **Work retirement is data on the receipt.** The journal stores `{work, route, paths}` when a step's answer commits. A first declaration that throws commits its failure step and `unrecorded` in that same update. A retirement is discharged only by a recorded `work.retire` of the same work and route, for a path that step's own input named. A receipt with no record loads as `unrecorded`, keeps its terminal verdict, and recovery leaves its Work staged. Not enforced: a scope's `route` is not checked against its `work.route`, recovery declares only under an equal build stamp, and a cell whose consumed revision left Work history counts as fulfilled. | [action-journal.ts](../ts/apps/host/src/action-journal.ts#L1875) `:1875`, [`owedRetirements`](../ts/apps/host/src/action-journal.ts#L55) `:82`, `:2205`; [action-receipts.ts](../ts/packages/agent-contracts/src/action-receipts.ts#L230) `:230`, `:295` | [journal-recovery-continuation.test.ts](../ts/apps/host/tests/journal-recovery-continuation.test.ts#L22) (cuts `later-throw`, `partial`, `same-path-other-route`, `fulfilled-outside-input`); [journal-stop-after-write.test.ts](../ts/apps/host/tests/journal-stop-after-write.test.ts#L315) `:315`; [legacy-action-journal.test.ts](../ts/apps/host/tests/legacy-action-journal.test.ts#L48); [journal-reply-settles.test.ts](../ts/apps/host/tests/journal-reply-settles.test.ts#L235) |
| **A shared read lives as long as its holders.** A `Demand` cell or a `flight` aborts the read's signal when the last holder releases. A notification during a read reruns it, and only the settled result is delivered. A poll is scheduled after the read settles. | [demand.ts](../ts/packages/runtime/src/demand.ts#L47) `:47`, `:96`, `:110`, `:125` | [demand.test.ts](../ts/packages/runtime/src/demand.test.ts#L18) `:18`, `:58`, `:97`; [resource-content-http.test.ts](../ts/apps/host/tests/resource-content-http.test.ts#L530) |
| **The shell reads a target only through its frame.** `useTargetReader` answers `checking` when no kernel frame holds custody. A Page admission arrives only with a real key and fence. `attachLeaseChild` answers `undefined` when no lease is bound yet and `null` when the lease refused. Not enforced: on a bound lease the test asserts only that the answer is not `null`, so an `undefined` answer there passes; the cleanup running once at retirement is asserted. | [kernel-scope.ts](../ts/apps/web/src/shell/kernel-scope.ts#L29), [admission-store.ts](../ts/apps/web/src/shell/admission-store.ts#L416), [contributions.ts](../ts/apps/web/src/shell/contributions.ts#L266) | [kernel-retention.test.tsx](../ts/apps/web/src/shell/kernel-retention.test.tsx#L28) `:28`, `:37` (`:107`); [contributions.test.tsx](../ts/apps/web/src/shell/contributions.test.tsx#L156) |
| **Optional identity in the matched spellings can only shrink.** In `ts/apps` and `ts/packages`, a new optional key, fence, basis or act fails the guard when one line spells it as `?:` or `.optional(` on an identity name, `.partial(`, `Partial<` over an identity type, a `z.union` with `z.undefined()` on a key or fence, or `Pick<HostSessionScope`. Not enforced: any other spelling passes, including `T \| undefined` on a required identity property and a declaration that spans lines, and `ts/products` is not scanned. | [compatibility.guard.test.ts](../ts/tests/repo-guards/src/compatibility.guard.test.ts#L9) patterns `:9`-`:22`, `:24` | [the guard itself](../ts/tests/repo-guards/src/compatibility.guard.test.ts#L55) against [its baseline](../ts/tests/repo-guards/src/compatibility.baseline.json) |

What the table does not say is as binding as what it says. Each "Not enforced" clause above is open. The host ledger holds these and the other open edges as Owed.

### Shell publication

Currently, [`shell.project`](../ts/apps/host/src/shell-state.ts) still constructs six-domain [`ShellCut`](../ts/packages/agent-contracts/src/shell-state.ts) frames on top of `/feed?after=<seq>`. Under [ADR 0068](adr/0068-post-foundation-refinements.md), the retired `Threads` domain leaves first and the remaining stamps collapse onto the single monotonic `host_fact.seq` cursor while preserving `shell-state.ts`'s three live safety fences (native-write open-doc fence, Save As hold, and idempotent tab/unread marks).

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
6. **Make mutation script-first.** Let Pea and developers prove awkward Revit mutation through guarded scripts and artifacts before freezing a host operation or generic apply API.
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
- `ts/apps/host/src/index.ts` - local host HTTP/RPC entrypoint (converging to `@pe/host-plugin` loaded by `t3-pe`).
- `ts/apps/pea/` - TypeScript Pea CLI/runtime surface. `pea host` and `pea script` are the operator surface; `pea --prompt` runs one headless Pea turn for black-box product probes.
- `dotnet/Pe.Shared.StorageRuntime/` - C# storage roots, atomic `StoredFile` handoff, and runtime state/output/log files.
- `dotnet/Pe.Revit.Global/` - document-owned Revit helpers, `DocShadow` RAM cache, and APS contracts.
- `dotnet/Pe.Revit/Extensions/` - strong primitives such as `FamilyDocument`, value coercion helpers, formula helpers, and parameter lookup helpers.
- `dotnet/Pe.Revit.FamilyFoundry/OperationProcessor.cs` - main Family Foundry execution orchestrator; intent and decisions in `docs/features/family/LEDGER.md`.
