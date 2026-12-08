# Pe.Tools Product Architecture

## Status

This is the repo-level orientation for how Pe.Tools product surfaces connect and how they should converge. It is intentionally target-oriented: it records the direction the repo is moving toward without pretending every package already has that final shape.

[ADR 0066](adr/0066-architecture-floor-and-alchemy-cutover.md) sets the standing **~105K–135K LOC** capability-core compass, the five non-overlapping target layers, and the sequenced cutover to **Effect 4.2.0**, **Alchemy** (`@alchemy.run/domain` + `EffectUI` on local `node:sqlite` WAL), one unified SDK Revit door, WebView2-only Revit surfaces, and a spike-gated headless T3 fork. Waves 0–1 (Effect 4.2.0, canonical SDK clients, `parse5`, One Revit Door) are merged; active Wave 2 ("One Surface, One Floor") slices live in [docs/features/substrate/MAP.md](features/substrate/MAP.md).

Use local package docs for implementation rules, `docs/features/` for feature intent, and `BUILD.md` for build, package, runtime, and Revit proof lanes.

## Product thesis

Pe.Tools should make Revit documents expose a compact, typed, inspectable, queryable, and eventually actionable data layer. That layer should be the common language used by Revit operators, Pea, host operations, scripts, UI, automation, tests, and feature packages.

The desired shape is:

- Revit-facing libraries own document meaning.
- Product shells own process/session/lifecycle concerns.
- Public operations, scripts, ribbon commands, CLIs, and future UI pages are adapters over shared libraries.
- Default document exposure stays shallow and bounded; deeper detail, joins, projections, and mutation are explicit.

## Surface map

| Surface                   | Current home                                                                                                                                                           | Current role                                                                                                                                                                                                             | Target posture                                                                                                                                                                                                                      |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Desktop Revit add-in      | `dotnet/Pe.App/AppCore.cs`, `dotnet/Pe.App/ButtonRegistry.cs`                                                                                                      | Starts inside desktop Revit, registers ribbon commands, logging, document events, module registrations, and host bridge lifecycle.                                                                         | Thin desktop shell over shared Revit-side runtime and feature libraries, with WebView2-only palettes retiring WPF `Pe.Revit.Ui` ([ADR 0066](adr/0066-architecture-floor-and-alchemy-cutover.md)).                                   |
| Host runtime              | `ts/apps/host/src/index.ts`, `ts/apps/host/src/call-route.ts`                                                                                | TS-built `Pe.Host.exe` local HTTP host — `POST /call`, `GET /ops`, `GET /pe/resources` (Readings: one SSE door over the host log) — plus the private WebSocket Host/Revit bridge, TS-owned local services, lifecycle coordination, settings document IO, and APS auth.  | Public product operation surface over library authority; converges on `@alchemy.run/domain` + local `node:sqlite` WAL with Revit as `Domain.ExternalSystem` and `Pe.Aps` as sole OAuth owner ([ADR 0066](adr/0066-architecture-floor-and-alchemy-cutover.md)). |
| Host contracts            | `dotnet/Pe.Shared.HostContracts/Operations/` (BridgeOp registry, ops, schema generator), `ts/packages/host-contracts/`                                    | Self-registering C# `BridgeOp` catalog — request/response DTOs, JSON Schemas, examples, field-options bindings, and agent metadata — served live from `GET /ops`; the checked-in typegen lockfile plus hand-authored TS-only op schemas live in `@pe/host-contracts`. | Stable public contract layer for callers; compile-time Roslyn → Effect Schema from C# `[Op]` DTOs ([ADR 0051](adr/0051-csharp-generates-effect-schema.md), [ADR 0066](adr/0066-architecture-floor-and-alchemy-cutover.md)) retires runtime `NJsonSchema`/Zod duplication. |
| Private Host/Revit bridge | `dotnet/Pe.Shared.HostContracts/Bridge/`, `dotnet/Pe.Revit.Global/Services/Host/`                                                                                      | WebSocket bridge between host and the single connected Revit session; dispatches bridge operations, scripting, and document queries.                                                                                     | Retiring in favor of one unified `Pe.Revit.Sdk` loopback HTTP + SSE door carrying native `touched`/`evidence` receipts ([ADR 0066](adr/0066-architecture-floor-and-alchemy-cutover.md)).                                            |
| Document data language    | `dotnet/Pe.Shared.RevitData/`                                                                                                                                          | Portable, Revit-assembly-free DTOs for handles, provenance, diagnostics, catalogs, context, schedules, families, sheets, and project index data.                                                                         | Deepest shared contract language for document state.                                                                                                                                                                                |
| Live document collectors  | `dotnet/Pe.Revit.DocumentData/`                                                                                                                                        | Reads Revit API/session/document facts into `Pe.Shared.RevitData` contracts with budgets, handles, provenance, and diagnostics.                                                                                          | Deepest live-document collection authority; reusable from host operations, scripts, tests, and DA-safe shells where possible.                                                                                                       |
| Revit shared runtime      | `dotnet/Pe.Revit.Global/`                                                                                                                                              | Internal shared Revit-side building blocks: document/session helpers, host runtime, bridge agent, document manager, reusable collectors.                                                                                 | Closest shared home for stable document-owned Revit behavior; keep session-owned behavior explicit.                                                                                                                                 |
| Settings and profiles     | `dotnet/Pe.Shared.StorageRuntime/`, `dotnet/Pe.Revit.SettingsRuntime/`, `ts/apps/host/src/settings.ts`, feature registrations                             | StorageRuntime owns preferences and machine state; Pods own portable source/settings/assets and excluded run output. Native Pod preparation owns capture validation, composition, and identity; feature libraries own semantic validation. TS host owns open/save and delegates composition. | Shared authoring/runtime backbone for settings-driven workflows, LSP-assisted hand-authored profiles, and future UI/schema surfaces.                                                                                                |
| Scripting                 | `dotnet/Pe.Shared.Scripting/`, `dotnet/Pe.Revit.Scripting/`                                                                                                            | Source normalization, policy, compile/load/execute, workspace bootstrap, artifacts, and host-owned Revit transaction boundaries.                                                                                         | Primary Pea exploration and early mutation path; promote stable repeated shapes into feature apply contracts and host operations.                                                                                                   |
| Pea operator workbench    | `ts/apps/pea/`                                                                                                                                                                                              | TypeScript/Node Revit/operator CLI and agent TUI. Bare `pea` launches the operator workbench in the source-linked dev lane; `pea --prompt` runs a headless turn.                                                        | Pea should choose among host operations, scripts, artifacts, and diagnostics; it should not encode repo-source, build, or dev-session assumptions.                                                                                  |
| Agent workbench UI        | `ts/packages/agent-contracts`, `ts/packages/runtime/src/route-workspace.ts`, `ts/apps/web/src/chat/`, `ts/apps/host/`, `ts/apps/web/` | The host owns the Pea runtime, durable Work keyed by route, document Address and optional workspace, semantic action receipts, and HTTP surface. Source dev starts a claimed Effect backend and a separate Vite frontend per worktree with one command; the installed host serves the built SPA. | UI shells depend on shared contracts and runtime workbench projection, not Pea internals. Thread targets supply context only (ADR 0024). One typed graph per route declares its subject, stages, verbs and readings, and the kernel in `ts/apps/web/src/shell/` executes it (ADR 0026, ADR 0027); views project those owners. The journal owns durable commands (ADR 0050, Effect workflow, is rejected); the SDK OpAttempt and each host effect store own effect identity (ADR 0049). Work commands remain editable intent. |
| Dev and proof tooling     | SDK `pe-revit`, `ts/package.json`, `dotnet/Pe.Dev.Cli/`, `BUILD.md`                                                                                        | SDK `pe-revit` owns source linking, Revit proof lanes, and execution-loop mechanics. Standard package scripts own TypeScript development. The interim `pe-dev` surface is automation-only; it does not orchestrate the host or web. `pea --prompt` is the headless black-box Pea probe. | Developer/operator tooling only; not a product semantic layer. |
| Automation shell          | `dotnet/Pe.Dev.RevitAutomation.Worker/`, `dotnet/Pe.Dev.RevitAutomation/`, `dotnet/Pe.Aps/`                                                                            | APS Design Automation worker, appbundle/activity orchestration, browse/cache/manifests, workitem submission, artifact inspection.                                                                                        | Sibling headless shell over DA-safe libraries, not a copy of `Pe.App` startup.                                                                                                                                                      |

Current caveats matter. `Pe.App` still directly wires more feature and runtime detail than the target shell would. `HostRuntime` currently lives in `Pe.Revit.Global.Services.Host`, which supports the thin-shell direction but is still internal shared runtime, not a polished public semantic layer. Automation is currently audit/probe/operator-adapter heavy, not a full alternate product shell.

## Authority flow

### Product homes

TypeScript product meaning lives in `ts/products/<product>/{domain,web,host,contract}`, with a workspace package per runtime (ADR 0046). `ducts` owns the shared duct rules and the standalone friction calculator. `duct-systems` owns network health and repair. `fans` owns fan calcs and complete-claim writes. Domain owns pure rules. Web and host are adapters, and contract owns published schemas and product-supplied Pea guide text.

Dependencies point down from web or host to domain to contract. Products consume declared shared-base exports at the same or a lower layer. Peers meet only through contracts, which any layer may import. The product-name guard rejects product folder names, declared product routes and product imports in generic code. Generated registration binds products to the host, web and Pea. Three Family contracts in `agent-contracts` stay until Family gets its own product slice.

Route generation discovers each product by the path of its declaration, `contract/src/product.ts` with `host/src/product.ts`. The generated imports use each package's `./product` export, so a missing export fails `tsc`. A home has one owner, the product that declares it. Another product uses that home from the owner's `homes`, and only the owner's host registers its reader. The generated assembly projects commands, readings, guides and host bodies from those declarations. The registry rejects duplicate keys. The shared sheet dispatcher uses each product's write declaration for its Work owner, so Fans can write model losses while Duct Systems saves the shared record.

Products declare retired route and Page vocabulary explicitly (`retired` in host route admission and `retiredPage` on the typed route). Old Work opens empty through the host’s saved-state decoder. Generated route tables project declarations rather than creating a second writable registry.

The durable direction is library authority first, adapter surfaces second:

```text
Operators / Pea / future UI / CLI / tests
  -> ribbon commands, host operations, scripts, settings docs, artifacts
  -> Pe.Shared.* contracts and Pe.Revit.* / feature libraries
  -> Revit Document / UIApplication session / APS / filesystem / product layout
```

For the local host loop:

```text
TS Pe.Host public POST /call operation
  -> TS local service or private Host/Revit bridge
  -> Revit-side collector, script execution, or feature API
  -> shared DTO/artifact response
```

For desktop Revit:

```text
Pe.App startup
  -> Revit ribbon, document/session events
  -> HostRuntime.Initialize(...) and bridge supervision
  -> shared Revit-side runtime and feature modules
```

For automation:

```text
Design Automation workitem
  -> automation shell entrypoint
  -> DA-safe document-owned collectors or workload handlers
  -> durable artifacts
```

Do not route automation through `Pe.App`; desktop and automation are sibling shells over shared DA-safe runtime pieces.

### Runtime ownership

Execution stays within one checkout or one installation. Dev CLI, host/web and Revit must prove the same checkout; installed adapters must prove the same canonical installation. Module location and SDK payload provenance establish ownership. Environment values, explicit session selectors, URLs and reachable ports cannot override it. Unknown or foreign owners refuse bridge registration and execution before dispatch. Installed host and Pea require the manifest-declared Node SEA path. Read-only machine diagnostics can display other runtimes without authorizing them.

The SDK owns session execution eligibility and adoption. A normal user-opened installed Revit remains eligible when the SDK independently proves the successfully loaded payload's installation owner. Pe.Tools projects the SDK's verdict rather than deriving permission from custody, a session-list row or bridge readiness. Installed updates must refuse affected dev sessions rather than treat them as an installed fleet. Checkout HR remains within its checkout.

Browser ownership persists in the page's module graph. `hostFetch` and EventSource carry that identity through Vite and host request admission, so a reused port cannot redirect a stale page into another runtime. Machine's `runtimeMatch` feeds the existing version chip. Owner match and payload freshness remain separate facts; disconnected, refused and unknown evidence cannot display as verified. The source seams are [service-identity.ts](../ts/packages/host-contracts/src/service-identity.ts), [request-identity.ts](../ts/apps/host/src/request-identity.ts) and [runtime.ts](../ts/packages/web-kernel/src/host/runtime.ts). [BUILD.md](BUILD.md#shared-service-primitive-and-explicit-lifecycle) owns launcher, lifecycle and proof-lane decisions; the [host ledger](features/host/LEDGER.md) owns the ruling and remaining acceptance.

### Host kernel laws

The TS host converges on `Declaration -> Admission -> Journal / Demand -> Projection`. Unlike the rest of this document, this table is not a target: each row is a law that code enforces today, with the code that enforces it and the test that fails when it breaks. A rule with no failing test stays in the [host ledger](features/host/LEDGER.md) until it has one. Five rows are enforced only in part: each one states the scope a test holds and then, after "Not enforced", the scope no test holds. Line anchors are from `33794642`, except the journal and native-read-fence anchors, which are from the PU-51 sign-off branch.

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

What the table does not say is as binding as what it says. Each "Not enforced" clause above is open. `Demand` has no guard that forbids another read-lifetime owner. The host ledger holds these and the other open edges as Owed.

### Shell publication

The host owns the Register. [`shell.project`](../ts/apps/host/src/shell-state.ts) publishes it on one [`ShellCut`](../ts/packages/agent-contracts/src/shell-state.ts) with six domains (Machine, Inventory, Places, Threads, Work and Runs). The browser displays closed cuts and projects the published rows for its surfaces.

The `see` act carries the Runs basis, item ids and source revisions. Its `mark` selects the `delivered` or `seen` revision map. The host validates the basis and revisions before it advances the selected map.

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

Hand-authored settings and feature profiles should remain pleasant to write in normal editors. JSON schemas, schema definitions, field options, examples, root bindings, generated workspace docs, and validation diagnostics should work together so developers get useful LSP autocomplete, hover/context, examples, and fast feedback while authoring profiles by hand.

This is a product architecture concern, not only an implementation detail. It crosses storage runtime, Revit settings runtime, feature profile contracts, schemas, examples, validation, Pea workflows, and future UI page generation. When changing settings/profile shapes, preserve or improve the editor-authoring experience unless there is a deliberate replacement path.

The settings runtime in [Pe.Revit.SettingsRuntime](../dotnet/Pe.Revit.SettingsRuntime/Json/) supplies JSON Schema for authored profiles. The [host settings service](../ts/apps/host/src/settings.ts) validates the composed settings with Ajv before returning its diagnostics. Keep that JSON Schema as the validation authority for authored settings. C# DTOs and operation metadata generate Effect Schema and TypeScript types for fixed operations under [ADR 0051](adr/0051-csharp-generates-effect-schema.md). Generator parity and runtime cutover remain open in [the host ledger](features/host/LEDGER.md#owed).

The same field-options machinery now also annotates the fixed operation surface: a bridge-op request DTO can carry `[FieldOptions]` and XML-doc summaries, which the operation catalog exposes as `x-options` and `description` on the request JSON Schema. The `/ops` playground and agents then get the same option datalists and field hints they get for settings — all resolved live from the connected session's value domains, with no per-caller config. See `BUILD.md` for the mechanism.

## Code sharing target

- Neutral shared packages (`Pe.Shared.*`) define portable product contracts, identity, storage, scripting primitives, and host operation shapes.
- Revit-side packages (`Pe.Revit.*`) translate those contracts to and from Revit API behavior.
- `Pe.Revit.DocumentData` should be the main live-document collector layer; `Pe.Shared.RevitData` should be the portable document-data language.
- `Pe.Revit.Global` is the nearest shared home for stable document-owned helpers and session infrastructure, but it should not absorb feature-specific policy prematurely.
- Feature packages such as Family Foundry should expose script-friendly library APIs where that makes Pea, host operations, and tests better.
- Host operations wrap stable, repeated product capabilities. Scripts remain the escape hatch for exploration, one-off joins, and early mutation shapes.
- Future frontend pages should render projections over host operations, schemas, document data, and artifacts; schema metadata should not replace document data contracts.

## Decision rules

Spatial geometry belongs to one operation. `Pe.Revit.Space.SpaceWorld` retains only change metadata between calls; query callers pass one `World` through related reads. `LinkedGeometryStore` reuses uncropped element geometry in bounded disk packs within one host-document opening, with conservative invalidation for link changes. Saved, unchanged host geometry can also be reused; unsaved changes and active transactions require native capture. Browser scene retention remains separately bounded. The [spatial ledger](features/spatial/LEDGER.md) records the memory policy and proof limits.

1. **Libraries own semantics.** Host operations, Pea, scripts, ribbon commands, CLIs, and UI pages are adapters unless they are explicitly defining a contract.
2. **Public host API means operation contracts.** The self-registering `BridgeOp` catalog (served from `GET /ops`, called over `POST /call`), request/response DTOs, operation metadata, and blessed client methods are public-facing. Bridge frames are private.
3. **Keep document-owned and session-owned behavior separate.** If behavior only needs `Document` / `FamilyDocument`, prefer document-centric helpers and DA-safe collectors. If it needs active/open UI state, keep it near `UIApplication`, `DocumentManager`, or session services.
4. **Do not collapse proof lanes.** Build/runtime/proof claims belong to `BUILD.md`; compile, artifact, deterministic, fresh, attached, session, and installed behavior are different authorities, and a Revit-backed claim also names the session's custody (ADR 0008).
5. **Make mutation script-first.** Let Pea and developers prove awkward Revit mutation through guarded scripts and artifacts before freezing a host operation or generic apply API.
6. **Keep Pea out of repo-source posture.** Pea is the deployed operator workbench. SDK `pe-revit` and repo docs own source, build, dev-session, and architecture workflows.
7. **Keep web/TUI/protocol shells thin.** Workbench shells should project shared runtime state and contracts. Do not reimplement transcript, tool calls, approvals, thread lists, model/mode/access, inspector, memory, or world/context lifecycle independently per surface.
8. **Keep hand-authored profiles editor-friendly.** Settings/profile schema changes should preserve useful LSP autocomplete, examples, and validation feedback for developers authoring JSON by hand.
9. **Prefer bounded projections over bespoke audit sprawl.** Add compact joins, page models, budgets, and diagnostics before creating one-off domain endpoints.

## Non-goals

This document is not:

- a build/runbook replacement for `BUILD.md`,
- a NuGet/public support matrix for every package,
- an exhaustive taxonomy of every entrypoint and process,
- a frontend generation design,
- or package-local implementation guidance.

When this document and a package-local `AGENTS.md` disagree about implementation detail, prefer the package-local doc and update this document only if the product boundary changed.

## Critical Entry Points

- `dotnet/Pe.App/AppCore.cs` - desktop Revit payload startup, host bridge bootstrap, ribbon initialization; the SDK generates the Revit application adapter.
- `dotnet/Pe.App/ButtonRegistry.cs` - top-level desktop command and ribbon exposure.
- `ts/apps/host/src/index.ts` - TS-built `Pe.Host.exe` HTTP/RPC/WebSocket host entrypoint.
- `ts/apps/pea/` - TypeScript Pea CLI/runtime surface. `pea host` and `pea script` are the operator surface; `pea --prompt` runs one headless Pea turn for black-box product probes.
- `dotnet/Pe.Shared.StorageRuntime/` - C# storage roots, module/document identity, runtime state/output/log files, APS settings lookup, and small settings metadata contracts.
- `dotnet/Pe.Revit.Global/` - document-owned Revit helpers, APS contracts, and DA-safe collector seams that both shells can share.
- `dotnet/Pe.Revit/Extensions/` - strong primitives such as `FamilyDocument`, value coercion helpers, formula helpers, and parameter lookup helpers.
- `dotnet/Pe.Revit.FamilyFoundry/OperationProcessor.cs` - main Family Foundry execution orchestrator; intent and decisions in `docs/features/family/LEDGER.md`.
