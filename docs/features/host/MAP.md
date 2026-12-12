# Portable Effect Host Core & −40K Floor Map (Re-Phased)

> Live effort map for `portable-host-core-20261212`.
> **Baseline:** Wave 0 (`w0-land-prereqs`) landed & verified green at `fc18defb3` on `crusade/portable-host-core-20261212` (accepted ADR 0072, merged `fix/pinned-t3-runtime`, Step 1 Windows Sandbox MSI + Tray/adoption fixes, Step 2 −99.7K mocked-test purge, zero-mock proof policy).
> **Companion ADR:** [ADR 0072](../../adr/0072-portable-effect-host-core.md) (refined during kickoff doubt with Fable + 4 codebase probes: ports-first topology eliminating double-rewrites, 5 bottom ports + Effect built-ins + `HostContributions` extension seam, honest calibrated LOC math).
> **Prod LOC Baseline at `fc18defb3` (non-test `.ts`/`.tsx`):** `apps/host/src` 51,566L · `packages/host-internal/src` 10,162L · `packages/mcps/src` 9,521L · `packages/runtime/src` 3,542L · `packages/host-contracts/src` 25,503L · `packages/ui/src` 4,654L · `apps/web/src` 36,520L · `packages/browser/src` 5,324L (kept) · `products/` 41,847L (kept).

## Nouns and invariants

- **Ports-First, Rebuild Once (No Double-Rewrite):** Land the narrow `@pe/host-core` port signatures, `InMemoryTestLayer`, desktop adapters (`apps/host/src/local/`), and Mechanical Gates 1/2/4 + Gate 3 skeleton **before** collapsing subsystems. Every subsystem (`RevitFleet`, `ActionJournal`, `HeavyReadCache`/`CheckpointHistory`, `ReadDoor`, `Homes/Settings`, Unified Door + In-Proc `/pe/mcp`) is rebuilt **once** directly inside `@pe/host-core` against Gate 3 as its fast dev loop—never wrapped bloated and never rewritten twice.
- **Zero product capability loss:** Preserve all five MEP product capabilities (`fans`, `ducts`, `duct-systems`, `rooms`, `takeoffs` — note: 4 `ts/products/*/host` directories exist because takeoffs host code lives in `ts/products/rooms/host/src/takeoffs.ts`), Family Foundry, Schedules, shared Human+Pea `Work` + undo, `One Find`, 3D `scene/`, `revit.js`, `teach*`, Timeline/History (`?at=` + compare-now), `@pe/ui` tactile components, **`@pe/browser`** (leave missing `/pe/browser/agent` untouched), and **Revit web scrapers** (all desktop-only tools live cleanly behind `HostContributions` in `ts/apps/host/src/local/`, never imported by `@pe/host-core`).
- **Clean Bottom Ports (5 narrow ports + Effect built-ins + `HostContributions`):**
  1. `AuthorityDb` & `CacheDb` — two Context tags over one synchronous Drizzle `CoreDb` (`BaseSQLiteDatabase<"sync", unknown, Schema>` from `drizzle-orm/sqlite-core` only; no `.run()` return inspection, use `.returning()`; discard fence file & WAL checkpoint worker stay in desktop adapter).
  2. `BlobStore` — async Effect SHA-256 CAS (local FS today, R2 later), plus a pure-JS sync SHA-256 helper for sync Drizzle transactions.
  3. `ContentStore` — logical `{ tier, homeId, relPath }` reads/writes/watches (local `Documents`/`G:\` + Google Drive guards today; DO manifests + R2 later).
  4. `RevitTransport` — swappable discovery + wire transport beneath `@pe/host-core`'s `RevitFleet` (loopback HTTP+SSE today; remote WSS/tunnel later).
  5. `PrincipalVerifier` & `Credentials` — auth verification (`p3` `authenticateRequest` today; OAuth later) and egress secrets (Aperture/env today; firm proxy later). **Stop enforcement (`RunRegistry`) is non-swappable core policy inside `@pe/host-core`.**
  - **Built-ins:** Use Effect v4.2's native `Clock` (`TestClock` in tests) and `Tracer`/OTel spans + a plain `HostConfig` value (no redundant `RuntimeEnv` port).
  - **`HostContributions` extension seam:** Lets `ts/apps/host/src/local/` register desktop-only capabilities (`PagePreviewCapturer` using `@pe/browser`, `LocalMcpTools` for Revit web scrapers / doc readers / `browser_*`, `RhvacRunner` for `rooms/host/rhvac-ops.ts`, `RevitLaunchStep` for `pe-revit` CLI steps, updates/machine routes) with zero imports from `@pe/host-core` or `products/*/host`.
- **Four uncheatable portability gates in `verify` (wired in `ts/scripts/gate.ts` / `verify.ts`):**
  1. **Gate 1 (`tsc` zero-Node core):** `ts/packages/host-core/tsconfig.json` compiles with `"types": []`, `"lib": ["ES2023", "WebWorker"]`, and zero Node-only deps (checked automatically by `gate.ts` + repo-guard ratchet).
  2. **Gate 2 (neutral bundle):** Rolldown (`vite-plus`) bundle with `platform: "neutral"` and `conditions: ["workerd", "import", "default"]` over `@pe/host-core` + all 4 `ts/products/*/host` packages fails on any transitive `node:fs`/`http`/`async_hooks`/`child_process`/`os`/`sqlite`/`crypto`/`path` import.
  3. **Gate 3 (two-instance in-process harness):** `ts/packages/host-core/tests/two-instance-portability.test.ts` boots Host A and Host B concurrently in one JS process on `InMemoryTestLayer` (`:memory:` SQLite, `MemCAS`, `MemContentStore`, `FakeRevitTransport`, `TestClock`) with `globalThis.fetch` throwing on any `127.0.0.1`/`localhost` URL—proving zero globals, zero self-HTTP, and two real implementations for every port with zero `vi.mock`.
  4. **Gate 4 (data & Drizzle ratchets):** oxlint bans raw `.prepare()`, `.run()` result inspection, `hostPeDb()`, and `node:*` in `@pe/host-core`; SQL `CHECK` on `pe.db` `home_write` forbids OS path prefixes (`C:\`, `G:\`, `\`); compile-only `do-sqlite-compat.typecheck.ts` checks `CoreDb` against `drizzle-orm/durable-sqlite`.
- **No mocked unit tests:** Zero `vi.mock`, jsdom, or synthetic wire snapshots. Prove via pure domain math, repo guards, Gate 1–4, real built `p3`, real Chromium, real SQLite crash loops, and `windows-desk` Revit 2026 + Windows Sandbox MSI.
- **Honest calibrated LOC budget (verified against `fc18defb3`):**
  - Kickoff code audit proved the initial −39.2K estimate double-counted and overstated several slices (`w1-revit-fleet` entire 32-file cluster is 9.76K total; `pe-routes.ts` is already single-pass; `packages/mcps/src` has 6.5K of kept scrapers/docs/catalog/CLI; `reading-stream.ts` was already deleted).
  - Calibrated mapped cuts below target **−18K to −26K net prod LOC** across Waves 1–4, with an active parallel spike measuring 5 additional unbudgeted levers (`call-route`/`pages-route` door kernel, file-backed state kinds + `store.ts`, `receipt-export.ts` onto tracer spans, `route-workspace`/`work-journal` overlap, and `host-contracts` 25.5K dead/redundant layers) to push as close to the −38K floor spirit as cleanly possible **without ever dropping data-integrity guards or capabilities**. Logged in `OWNER-QUEUE.md`.

## Frozen 5-Line Seam Contracts (Shared Across All Writers)

### 1. Database (`AuthorityDb` / `CacheDb`)
1. **Source of Truth:** `pe.db` (`AuthorityDb`) owns durable commands, attempts, work, facts, and logical home writes; `cache.db` (`CacheDb`) owns disposable heavy-read indexes and element invalidation maps.
2. **Identity Key:** Monotonic `seq` / UUID keys inside SQLite; migrations share one ordered registry with pre-assigned IDs (`0004_home_write_logical_paths` next).
3. **Effect Stamper & Durability:** `read(f)` and `tx(label, f)` accept **synchronous callbacks only** (`f: (db: CoreDb) => A`, zero interleaving inside transactions — identical to Cloudflare DO `transactionSync`); desktop adapter retains `synchronous=FULL`, discard fence file, and async WAL worker.
4. **Boundary:** Core imports `drizzle-orm/sqlite-core` only; never inspects driver-specific `.run()` return shapes (uses `.returning()`); `do-sqlite-compat.typecheck.ts` proves `drizzle-orm/durable-sqlite` assignability.
5. **Deleted Owner:** Global `hostPeDb()`, `sharedPeDb()` path map, raw `.prepare()` in core/caches, and flat-file cache fallbacks.

### 2. `RevitFleet` ↔ `ActionJournal` (and Stop)
1. **Source of Truth:** SDK SSE `/events` stream (`(incarnationId, seq)`) + `GET /op/:id` receipts own live Revit session/attempt truth; `pe.db` `command`/`op_attempt` rows own durable action truth; core `RunRegistry` owns live Pea turn open/Stop state.
2. **Identity Key:** Session = `sessionId`; Open document = `OpenFence { incarnationId, openId, keyEpoch }`; Command = caller-minted `actionId`; Native attempt = step UUID `requestId` (`op_attempt.id`); Run = `(thread, turn, attempt)`.
3. **Effect Stamper & Durability:** Admission commits `running` + claims + Stop check + declarative retirement spec in one sync `AuthorityDb.tx`; `dispatched_ms` commits **strictly before** first wire send; terminal `succeeded`/`failed` requires 64-hex `VerifiedNativeEvidence` minted from raw wire bytes. **`cancel(requestId)` bypasses the serial slot and immediately sends `POST /op/<id>/cancel` without awaiting `POST /op/run`'s HTTP response.** On `RunRegistry.stop(ref)`, `ActionJournal` synchronously blocks new Work/action writes (`workCallerRefusal` enforces `assertRunAdmission` for `pea`) and immediately cancels all running/queued native steps of that run.
4. **Boundary:** `RevitFleet.dispatch(attempt)` returns typed outcome including honest `unknown`; `opState(requestId)` is the sole recovery read; `cancel(requestId)` bypasses the slot. Fleet never retries; Journal never touches transport; CLI-spawned step kind (`pe-revit`) is injected via `HostContributions`.
5. **Deleted Owner:** `action-dispatch.ts` global `owners` Map, `ActionJournal`'s 8-map in-memory shadow mirror + `fold()`/callback maps, `host-internal/dispatch.ts` dead `cancelQueued`/`revokedBeforeQueue` + 1s PID death poller, 3 overlapping 5s SDK pollers, and `control.ts` dead legacy grant branches.

### 3. `ReadDoor` ↔ `HeavyReadCache` & `CheckpointHistory`
1. **Source of Truth:** `POST /pe/reads/value` is the sole read HTTP door; `HeavyReadCache` (`CacheDb` + async `BlobStore`) owns disposable derived heavy reads (Loaded Families, Schedules, `rooms` Takeoff captures, `ducts` retained `snapshot`/`tables`, 3D Space PSC1 `.bin`); `CheckpointHistory` (`history_point`, `history_publication`, `history_work`) owns `?at=` read-only snapshots.
2. **Identity Key:** Heavy cache = `(kind, scopeKey, digest)`; Checkpoint = `(documentKey, historyPointId)` + `(paneInstance, read, argsKey)`; Flight dedupe = `(readKey, canonicalArgs, caller, seq)`.
3. **Effect Stamper & Durability:** Read handlers use read-only Effect requirement `R` (`RevitRead | WorkRead | HomeRead | HeavyReadCache | Deps` — never `RevitWrite`/`WorkWrite`); leaf services record canonical `FeedDep`s into a fiber-scoped `Ref`; shared flights via `Deferred` + `Scope` return `{ value, deps }` so joiners receive all deps; `FactClock` drift retries then fails `409 read.refresh-needed`. History captures already-answered `StatelessRead` JSON off the live read path; `x-pe-history-point` fails closed (`409 history.read-only`) on writes.
4. **Boundary:** `HeavyReadCache` and `CheckpointHistory` never see `RequestIdentity`; `ReadDoor` alone owns deps, seq fencing, and flight dedupe. `ts/products/*/domain` stays pure sync TS, `contract/` stays Zod, and all 4 `ts/products/*/host` packages compile `--platform=neutral` (`duct-catalogs` → `ContentStore`, `rhvac-ops` → `HostContributions.RhvacRunner`, `takeoffs` → `HeavyReadCache` + sync SHA-256).
5. **Deleted Owner:** ADR 0031 dormant input-recording & replay stack (`native-recording.ts`, `input-occurrence.ts`, `recording-points.ts`, `recorded-native-read.ts`, `work-inputs.ts`, `input-recording.ts`), `kept-captures.ts` flat-file/raw-SQL, `POST /pe/reading`, `resource-adapters.ts`, `builtin-inputs.ts`, `reads/evaluator.ts`, `runtime/demand.ts`, and `environment-state.ts`'s disagreeing browser dep table.

### 4. Unified Door Kernel ↔ In-Process `/pe/mcp`
1. **Source of Truth:** One route/operation table inside `@pe/host-core`: `{ id -> { schema, handler(input): Effect<Out, DoorFailure, R> } }` with two front ends: Web-Standard HTTP/WS door and direct in-process typed client on the same fiber.
2. **Identity Key:** Explicit fiber-scoped `RequestIdentity` value passed per request/hop (including initiating `p3` principal + per-hop `thread:turn`, never mutated on a shared session object).
3. **Effect Stamper & Durability:** Every door decodes once, verifies principal once via `PrincipalVerifier`, checks `RunRegistry` once, executes the Effect handler once, and maps typed `DoorFailure` once.
4. **Boundary:** `/pe/mcp` calls the in-process typed client directly on the same fiber (zero self-HTTP, zero ALS, zero disk outbox); `pages-route` `live.forward` calls the same in-process client; out-of-proc `pea` CLI keeps its thin HTTP client; desktop MCP tools (`revit_docs_*`, `read_document`, `read_image`, `browser_*`) and Chromium `PagePreviewCapturer` plug in via `HostContributions`.
5. **Deleted Owner:** In-host `AsyncLocalStorage` (`invocation-context.ts` host path, `catalog-command-context.ts`, `mcp-analytics.ts`, `receipt-export.ts` ALS), all 14 same-process `fetch("http://127.0.0.1:...")` sites in `packages/mcps`, `pages-route.ts` loopback `live.forward`, in-host `hostFetch`/disk outbox, and duplicated target/error-mapping plumbing across `call-route.ts`/`pages-route.ts`/`capability-act.ts`/`gateway-actions.ts`.

### 5. Homes, Settings & Logical Paths
1. **Source of Truth:** `pe.db` `home_write` table + `ContentStore` (backed by local FS + Google Drive guards on desktop, DO manifests + R2 later) + `BlobStore` CAS.
2. **Identity Key:** Logical address `{ tier, homeId, relPath }` (never OS paths) and monotonic integer `home_write.seq` for undo/timeline (never `{ path, sha256 }` content matching).
3. **Effect Stamper & Durability:** `home-apply` stages temp files on **first-save as well as overwrite**, writes blobs before recording `home_write`, and retracts `home_write` on rename failure; Aperture Save/Clear writes tier files **before** mutating T3 settings so errors never leave mutated state while claiming "Nothing changed"; `pe.db` SQL `CHECK` forbids `C:\`, `G:\`, or `\` in `home_write`.
4. **Boundary:** `@pe/host-core` manipulates only logical `{ tier, homeId, relPath }` via `ContentStore`; OS path resolution, NTFS casing, and Google Drive watches stay strictly inside `ts/apps/host/src/local/content-store.ts`.
5. **Deleted Owner:** Raw OS path persistence in `home_write`, `tiered-settings.ts` content-hash `afterRestore` scan (which broke `A → B → A` undo), import-time `registerTimelineSource`, and `content-roots.ts` global `owners` Map + timers.

## Ordered deletable slices

Wave: 0 w0-land-prereqs
Wave-Status: 0 CLOSED
Estimate: w0-land-prereqs 2h 0L 0

Wave: 1 w1a-pre-moves w1a-p3-auth-and-pin w1a-ui-and-web-fixes
Wave-Status: 1 ACTIVE
Estimate: w1a-pre-moves 3h 0L 0
Estimate: w1a-p3-auth-and-pin 4h 0L 0
Estimate: w1a-ui-and-web-fixes 3h 200L -

Wave: 2 w1b-core-ports-and-gates w1b-adapters-and-harness
Wave-Status: 2 PENDING
Estimate: w1b-core-ports-and-gates 5h 1200L +
Estimate: w1b-adapters-and-harness 4h 800L +

Wave: 3 w2-revit-fleet w2-journal-and-stop w2-cache-and-history w2-read-door-and-products w2-homes-and-settings
Wave-Status: 3 PENDING
Estimate: w2-revit-fleet 6h 2800L -
Estimate: w2-journal-and-stop 7h 2200L -
Estimate: w2-cache-and-history 6h 4500L -
Estimate: w2-read-door-and-products 6h 2400L -
Estimate: w2-homes-and-settings 5h 1000L -

Wave: 4 w3-one-door-and-inproc-mcp w3-shell-boot-and-globals-purge w3-gate3-full-scenarios
Wave-Status: 4 PENDING
Estimate: w3-one-door-and-inproc-mcp 7h 5000L -
Estimate: w3-shell-boot-and-globals-purge 5h 3000L -
Estimate: w3-gate3-full-scenarios 4h 600L +

Wave: 5 w4-linux-real-harnesses w4-windows-live-proof
Wave-Status: 5 PENDING
Estimate: w4-linux-real-harnesses 3h 400L +
Estimate: w4-windows-live-proof 3h 0L 0

### Wave 0 — Merge Completed Pre-Reqs & Codify Real-Harness Proof Policy

| Slice | Status | Disjoint File Set | Falsifier | Observed Paths |
|---|---|---|---|---|
| `w0-land-prereqs` | `landed` | Wave 0 base `fc18defb3` | Verified green on Linux (`pnpm --dir ts verify` + portable `.NET` build/tests). | `fc18defb3` |

### Wave 1 (1A) — Unblockers & Independent Parallel Tracks

| Slice | Status | Disjoint File Set | Falsifier | Observed Paths |
|---|---|---|---|---|
| `w1a-pre-moves` | `pending` | `ts/packages/host-contracts/` (split 8 Node-importing files `store.ts`, `product-paths.ts`, `service-identity.ts`, `kinds.ts`, `service-credentials.ts`, `store-values.ts`, `script-revision.ts`, `windows-path.ts` out of portable graph), `ts/packages/mcps/src/pea/*.generated.ts` + portable catalog registries (move out of `@pe/mcps` so core/web/host never depend on `@pe/mcps` for product wiring), `ts/packages/host-internal/src/sqlite/pe-db.schema.ts` & `pe-db.migrations.ts` (split table schemas cleanly per owner, reserve migration `0004_home_write_logical_paths`), plus importer updates | (1) Zero `node:*` imports remain in `@pe/host-contracts` portable subpaths. (2) Zero generated product registries live inside `@pe/mcps`. (3) Typecheck, `pnpm codegen:check`, and `ts/tests/repo-guards` pass cleanly. | `ts/packages/host-contracts/src/{store,product-paths,service-identity,kinds,service-credentials}.ts`, `ts/packages/mcps/src/pea/`, `ts/packages/host-internal/src/sqlite/pe-db.{schema,migrations}.ts` |
| `w1a-p3-auth-and-pin` | `pending` | External repo `/home/pe/src/t3code-pe-w3` (`positive-energy-labs/p3`: `apps/server/src/auth/EnvironmentAuth.ts`, `server.ts`, `ProviderSessionManager.ts`, MCP session principal propagation), `product.payloads.json` | (1) `p3` checks `environment:maintain` (not `relay:configure`) for `owner`, propagates initiating principal into Pea MCP turns so paired read-only `client` cannot escalate to Pea write authority, and pins turn attribution per MCP hop without live-turn drift. (2) Verified on real built `p3` on Linux; Windows x64 archive built, published as `t3-runtime-<sha>`, and pinned with matching SHA-256 in `product.payloads.json`. | `/home/pe/src/t3code-pe-w3`, `product.payloads.json`, `ts/apps/host/scripts/stage-t3-runtime.mjs` |
| `w1a-ui-and-web-fixes` | `pending` | `ts/packages/ui/src/{overlay/,tactile/,list/,write/,grid/}`, `ts/apps/web/src/work/file-editor.tsx`, `ts/apps/web/src/frame/navigation.tsx`, `ts/tests/repo-guards/src/ui-ground.guard.test.ts` | (1) Unifies `@pe/ui` overlay coordination (`overlayOpen` sees `@ui-sdk` `popover="manual"`, retires internal duplicate `Popover`/`Dialog` split and `data-slot` collision). (2) Fixes `FileEditor`'s dependency-less `useEffect` and `null -> null` adopting hang. (3) Fixes all 3 `frame/navigation.tsx` Place races (`close` serialized through `inOrder`, live post-close `beside` selection, opener effect does not re-open closed Place). (4) Widens `ui-ground.guard.test.ts` F4/F5 CSS guards beyond `packages/ui/src` and passes `ui-ground.guard.test.ts` + `boot-smoke.ts`. | `ts/packages/ui/src/overlay/popover.tsx`, `ts/packages/ui/src/tactile/face.ts`, `ts/apps/web/src/work/file-editor.tsx`, `ts/apps/web/src/frame/navigation.tsx`, `ts/tests/repo-guards/src/ui-ground.guard.test.ts` |

### Wave 2 (1B) — `@pe/host-core` Skeleton, Frozen Ports, Adapters & Mechanical Gates 1–4

| Slice | Status | Disjoint File Set | Falsifier | Observed Paths |
|---|---|---|---|---|
| `w1b-core-ports-and-gates` | `pending` | `ts/packages/host-core/` (new package: `package.json`, `tsconfig.json`, `src/ports/*`, `src/sha256.ts`, `src/contributions.ts`, `tests/do-sqlite-compat.typecheck.ts`), `ts/pnpm-workspace.yaml`, `ts/scripts/gate.ts`, `ts/scripts/check-neutral-bundle.ts`, `ts/scripts/oxlint-boundaries.js`, `ts/vite.config.ts`, `ts/tests/repo-guards/src/host-core.guard.test.ts`, `docs/adr/0072-portable-effect-host-core.md` (5-port + `HostContributions` addendum) | (1) **Gate 1 live & green:** `@pe/host-core` compiles with `"types": []`, `"lib": ["ES2023", "WebWorker"]`, zero Node deps, enforced by `gate.ts` + repo guard. (2) **Gate 2 live & green** on `@pe/host-core` using Rolldown (`vite-plus`, `platform: "neutral"`, `conditions: ["workerd", "import", "default"]`), with explicit product-host target list tightened in Wave 3. (3) **Gate 4 live & green:** oxlint bans `.prepare()`, `.run()` result inspection, `hostPeDb()`, and `node:*` in `@pe/host-core`; `do-sqlite-compat.typecheck.ts` compiles cleanly against `drizzle-orm/durable-sqlite`. (4) Per-package prod LOC census vs `fc18defb3` wired. | `ts/scripts/gate.ts`, `ts/scripts/oxlint-boundaries.js`, `ts/vite.config.ts`, `ts/pnpm-workspace.yaml` |
| `w1b-adapters-and-harness` | `pending` | `ts/apps/host/src/local/` (desktop adapters for `AuthorityDb`, `CacheDb`, `BlobStore`, `ContentStore`, `RevitTransport`, `PrincipalVerifier`, `Credentials`, `HostContributions`: `PagePreviewCapturer`, `LocalMcpTools`, `RhvacRunner`, `RevitLaunchStep`), `ts/packages/host-core/src/testing/in-memory-layer.ts`, `ts/packages/host-core/tests/two-instance-portability.test.ts` | (1) `InMemoryTestLayer` (`:memory:` Drizzle SQLite, `MemCAS`, `MemContentStore`, `FakeRevitTransport` modelling `requestId` dedupe + `GET /op/:id` + instant `cancel`, `TestClock`) boots Host A & Host B concurrently in one process with `globalThis.fetch` throwing on loopback URLs (zero `vi.mock`). (2) Desktop adapters compile cleanly and wrap existing local implementations behind the frozen ports so Wave 3 writers build directly on `@pe/host-core` + Gate 3. | `ts/apps/host/src/local/`, `ts/packages/host-core/tests/two-instance-portability.test.ts` |

### Wave 3 (2) — Rebuild Every Core Subsystem ONCE Directly Inside `@pe/host-core`

| Slice | Status | Disjoint File Set | Falsifier | Observed Paths |
|---|---|---|---|---|
| `w2-revit-fleet` | `pending` | `ts/packages/host-core/src/fleet/`, `ts/apps/host/src/{sdk-bridge*.ts,sdk-dispatch.ts,sdk-session.ts,bridge.ts,bridge-inventory.ts,session-inventory.ts,session-route.ts,native-wire.ts,native-read*.ts,native-receipts*.ts,document-marks.ts,instances-actions.ts,machine.ts}`, `ts/packages/host-internal/src/{dispatch.ts,bridge.ts}`, `ts/packages/host-contracts/scripts/host-typegen.ts` | (1) Single SSE-driven `RevitFleet` inside `@pe/host-core` over `RevitTransport` keeping serial per-Revit write slot, idempotent `requestId`, `GET /op/:id`, `VerifiedNativeEvidence`, explicit session targeting, and typed generated `RevitOps` Effect client. (2) **Fixes Stop Bug 1B:** `cancel(requestId)` bypasses the serial slot and immediately sends `POST /op/<id>/cancel` without waiting on `POST /op/run`'s 7s HTTP timeout. (3) Deletes 3 overlapping 5s pollers, 1s PID death poller, dead `cancelQueued`/`revokedBeforeQueue`, `sdk-session.ts` dual caches, and triple session-view translation; moves CLI-spawned step kind to `HostContributions`. (4) Gate 3 fleet tests + `pnpm codegen:check` green; ~2.8K net deletion. | `ts/apps/host/src/sdk-bridge.ts`, `ts/apps/host/src/sdk-dispatch.ts`, `ts/packages/host-internal/src/dispatch.ts`, `ts/apps/host/src/machine.ts` |
| `w2-journal-and-stop` *(High-Stakes)* | `pending` | `ts/packages/host-core/src/journal/`, `ts/apps/host/src/{action-journal.ts,action-dispatch.ts,journal-rows.ts,control.ts,runs.ts,run-registry.ts,receipt-services.ts,work-write-boundary.ts,command-executor.ts,command-registry.ts}`, `ts/packages/host-internal/src/command-executor.ts`, `ts/apps/host/src/family-actions.ts` (retirement declaration only), `ts/apps/host/scripts/pe-db-crash-loop.ts` | (1) `ActionJournal` + non-swappable `RunRegistry` rebuilt inside `@pe/host-core` over `AuthorityDb` (`command`/`op_attempt` rows as truth; `FiberMap`; query-based boot recovery; declarative retirement preserving `family-actions.ts` cell-level `confirmedRetirement` safety; fallback to porting proven class if rows-as-truth fails crash loop twice). (2) **Fixes Stop Bug 1A & Bug 2:** `RunRegistry.stop` synchronously cancels running/queued Revit steps via `RevitFleet.cancel`, and `workCallerRefusal` + `blobs.put` enforce `assertRunAdmission` for `caller.kind === "pea"`. (3) Deletes `action-dispatch.ts` global map and legacy `control.ts` grant branches. (4) `pe-db-crash-loop` + Gate 3 Stop/disconnect tests pass with 0 false answers; ~2.2K net deletion. | `ts/apps/host/src/action-journal.ts`, `ts/apps/host/src/control.ts`, `ts/apps/host/src/run-registry.ts`, `ts/apps/host/scripts/pe-db-crash-loop.ts` |
| `w2-cache-and-history` | `pending` | `ts/packages/host-core/src/{cache/,history/}`, `ts/apps/host/src/{native-recording.ts,recording-points.ts,recorded-native-read.ts,input-occurrence.ts,input-context.ts,work-inputs.ts,reads/history.ts,reads/history-routes.ts}`, `ts/packages/host-internal/src/{input-recording.ts,input-occurrence.ts,kept-captures.ts,sqlite/cache-readings.ts,sqlite/retained.ts}`, `ts/apps/web/src/work/history-rail.tsx` | (1) Deletes dormant ADR 0031 input-recording & replay stack, `kept-captures.ts` flat-file/raw-SQL, and `retained.ts` recording basis. (2) Unifies Loaded Families, Schedules, `rooms` Takeoff captures, `ducts` retained `snapshot`/`tables`, and 3D Space PSC1 `.bin` onto `@pe/host-core` `HeavyReadCache` (`CacheDb` + async `BlobStore`). (3) Separates standalone SQLite `CheckpointHistory` (`?at=` + compare-now + Restore, off live read path). (4) `history-wal-crash` + Gate 3 cache/history tests green; ~4.5K net deletion. | `ts/apps/host/src/native-recording.ts`, `ts/packages/host-internal/src/sqlite/{cache-readings,retained}.ts`, `ts/apps/host/src/reads/history.ts` |
| `w2-read-door-and-products` | `pending` | `ts/packages/host-core/src/reads/`, `ts/apps/host/src/{builtin-inputs.ts,resource-adapters.ts,reads/door.ts,reads/inputs.ts,reads/routes.ts,reads/read-ownership.ts}`, `ts/packages/host-internal/src/{product.ts,reads/*,builtin-read-handles.ts}`, `ts/packages/runtime/src/demand.ts`, `ts/products/{ducts,duct-systems,fans,rooms}/host/src/`, `ts/apps/web/src/{host/environment-state.ts,work/sheet.tsx,routes/settings.tsx,settings/host.ts}` + web importers of `environment-state.ts` | (1) Effect `ReadDoor` inside `@pe/host-core` with compile-time read-only `R`, fiber-scoped `Ref<Set<FeedDep>>`, and `Deferred`+`Scope` flight dedupe returning `{ value, deps }`. (2) Retires `POST /pe/reading`, `resource-adapters.ts`, `builtin-inputs.ts`, `reads/evaluator.ts`, `runtime/demand.ts`, and `environment-state.ts`'s disagreeing dep table (migrating web callers to `POST /pe/reads/value` + `useRead`). (3) Converts all 4 `ts/products/*/host` packages to Effect handlers (`duct-catalogs` → `ContentStore`, `rhvac-ops` → `HostContributions.RhvacRunner`, `takeoffs` → `HeavyReadCache` + sync SHA-256) and **flips Gate 2 ON across `@pe/host-core` + all 4 `products/*/host`**. (4) Completes host `StateCell` for `settings` and removes browser fallback line in `sheet.tsx`. (~2.4K net deletion.) | `ts/apps/host/src/builtin-inputs.ts`, `ts/apps/host/src/resource-adapters.ts`, `ts/products/rooms/host/src/rhvac-ops.ts`, `ts/apps/web/src/host/environment-state.ts` |
| `w2-homes-and-settings` *(High-Stakes)* | `pending` | `ts/packages/host-core/src/homes/`, `ts/apps/host/src/{home-apply.ts,tiered-settings.ts,settings.ts,settings-file-work.ts,aperture-gateway.ts,content-roots.ts,content-catalog.ts,pod-transfer.ts,pod-capture.ts,packages.ts,reads/work-timeline.ts}`, `ts/packages/host-internal/src/home-files.ts`, `ts/packages/host-internal/src/sqlite/pe-db.migrations.ts` (`0004`) | (1) Migrates `home_write` to portable logical `{ tier, homeId, relPath }` with SQL `CHECK` forbidding `C:\`, `G:\`, `\` (Gate 4). (2) Fixes Aperture Save/Clear (writes tier files *before* mutating T3 settings). (3) Fixes `home-apply.ts` crash window (stages temp files on first-save too, retracts `home_write` on rename failure). (4) Fixes `tiered-settings.ts` `A → B → A` hidden saves (keys undo/timeline off integer `home_write.seq`; deletes import-time `registerTimelineSource`). (5) Moves `Homes/Pods/Settings` onto `@pe/host-core` over `ContentStore` + `BlobStore` + `AuthorityDb`, deleting `content-roots.ts` global `owners` timers. | `ts/apps/host/src/home-apply.ts`, `ts/apps/host/src/tiered-settings.ts`, `ts/apps/host/src/aperture-gateway.ts`, `ts/apps/host/src/content-roots.ts` |

### Wave 4 (3) — Unified Door Kernel, In-Proc `/pe/mcp`, Shell Extraction & Full Gate 3 Suite

| Slice | Status | Disjoint File Set | Falsifier | Observed Paths |
|---|---|---|---|---|
| `w3-one-door-and-inproc-mcp` | `pending` | `ts/packages/host-core/src/{doors/,mcp/}`, `ts/apps/host/src/{call-route.ts,pe-routes.ts,pe-services.ts,pages-route.ts,page-publication.ts,capability-act.ts,gateway-actions.ts,gateway-catalog.ts,mcp-route.ts,mcp-analytics.ts,request-identity.ts,feed.ts}`, `ts/packages/mcps/src/`, `ts/packages/runtime/src/invocation-context*.ts`, `ts/packages/host-internal/src/catalog-command-context.ts` | (1) Collapses duplicated decode/identity/target/error-mapping across `call-route`, `pe-routes`, `pages-route`, `capability-act`, `gateway-actions` onto one `@pe/host-core` route table with HTTP/WS + direct in-proc typed client front ends. (2) `/pe/mcp` and `pages-route` `live.forward` call the in-proc client on the same fiber with explicit `RequestIdentity` (carrying `p3` initiating principal + per-hop turn attribution, zero mutable `session.context.caller`). (3) Deletes in-host `AsyncLocalStorage`, all 14 same-process `fetch("http://127.0.0.1:...")` sites in `packages/mcps`, in-host `hostFetch`, and disk outbox hacks (keeping `pea` CLI HTTP client + `@pe/browser` `PagePreviewCapturer` + Revit web scrapers/doc tools intact behind `HostContributions`). (~5.0K net deletion.) | `ts/apps/host/src/call-route.ts`, `ts/apps/host/src/pages-route.ts`, `ts/apps/host/src/mcp-route.ts`, `ts/packages/mcps/src/` |
| `w3-shell-boot-and-globals-purge` *(High-Stakes)* | `pending` | `ts/apps/host/src/{host-program.ts,plugin.ts,app.ts,host-ownership.ts,host-lifecycle.ts,family-actions.ts,families-reader.ts,receipt-export.ts}`, `ts/products/families/` (or owning product folder), `ts/packages/host-internal/src/sqlite/pe-db.ts`, remaining module-global cleanups & approved LOC-spike trims | (1) Single shared Effect Layer boot graph serves both `host-program.ts` and `plugin.ts` (zero `Effect.serviceOption` runtime throws). (2) Deletes `host-ownership.ts` (182 hits), `hostPeDb()`, `hostState()`, `sharedPeDb()` map, and all remaining host module singletons. (3) Moves `family-actions.ts` + `families-reader.ts` cleanly out of core host into product adapter; absorbs validated LOC-lever spike trims (state files into `pe.db`, `receipt-export` onto tracer spans, dead `host-contracts` weight). (~3.0K+ net deletion.) | `ts/apps/host/src/host-program.ts`, `ts/apps/host/src/plugin.ts`, `ts/apps/host/src/host-ownership.ts`, `ts/apps/host/src/family-actions.ts` |
| `w3-gate3-full-scenarios` | `pending` | `ts/packages/host-core/tests/` | (1) Gate 3 `two-instance-portability.test.ts` boots Host A & Host B concurrently on `InMemoryTestLayer` with poisoned loopback `fetch`, proving zero cross-contamination across HTTP, `/pe/mcp`, WS `/feed`, Pages `live.forward`, two-guard held actions (`synchronize`/`discard`), single-use receipts, mid-write `RevitTransport` disconnect recovery, `A → B → A` `home_write.seq` undo, paired-client write refusal, and Stop cancellation (zero `vi.mock`). (2) All 4 Gates pass in `pnpm --dir ts verify`. | `ts/packages/host-core/tests/two-instance-portability.test.ts` |

### Wave 5 (4) — Real End-to-End Proofs & Cold-Read Closeout

| Slice | Status | Disjoint File Set | Falsifier | Observed Paths |
|---|---|---|---|---|
| `w4-linux-real-harnesses` | `pending` | `ts/tests/e2e/`, `ts/apps/host/scripts/pe-db-crash-loop.ts`, `ts/scripts/verify.ts` | (1) Absorbs Step 2 browser invariants into real Chromium `boot-smoke.ts` / `ts/tests/e2e/`: dev-proxy `/actions/cancel` forwarding, bare `/find` outside WebView2 firing zero requests, theme boot parity + WebView2 auto-yield, `FileEditor` real conflict save against a real host. (2) Full Linux `pnpm --dir ts verify` passes with Gates 1–4, real built `p3`, real Chromium, and real SQLite crash loops all green. | `ts/tests/e2e/`, `ts/apps/host/scripts/pe-db-crash-loop.ts` |
| `w4-windows-live-proof` | `pending` | `tools/acceptance.py`, `tools/release-sandbox/`, `docs/features/host/LEDGER.md`, delete `docs/features/host/MAP.md` on close | (1) On `windows-desk`: real Revit 2026 acceptance drive passes Pea write with `thread:turn` receipt, **live Stop aborting/blocking mutation**, Fans write, explicit session targeting, History `?at=` + compare-now, and `One Find`. (2) Clean Windows Sandbox MSI install + `0.7.41 → next` MajorUpgrade passes (0 consoles, 0 `/_t3/pair` locally, 0 stragglers, `InstalledClosure` hash match). (3) Non-author cold-read review confirms Gates 1–4 wired in `verify` with zero bypasses and records final net LOC delta in `docs/features/host/LEDGER.md`. | `tools/acceptance.py`, `tools/release-sandbox/`, `docs/features/host/LEDGER.md` |

## Deletion criteria

- Delete `docs/features/host/MAP.md` once Waves 0–5 close (promoting any durable `Tried & rejected` findings into `docs/features/host/LEDGER.md`).
- Effort closes **only** when:
  1. All **4 mechanical portability gates** are wired and green in `pnpm --dir ts verify`.
  2. Net production LOC delta vs `fc18defb3` is honestly verified by the per-package census (pushing as far toward the −40K floor spirit as genuine deletions allow without dropping data-integrity guards or capabilities), while preserving 100% of MEP products, `@pe/browser`, Revit web scrapers, Timeline/History (`?at=`), and `@pe/ui`.
  3. All Wave A/B security & durability defects—including the live Revit **Stop** bug proven in Step 1—are proven fixed on real Linux and `windows-desk` lanes (zero mocked unit tests added).
  4. Non-author cold-read sign-off verifies zero bypasses around Gates 1–4 and confirms the new pinned `p3` runtime archive is published and hash-verified.

## Risk tier per surface

- **High-Stakes Triad (non-author review before landing):**
  - `w2-journal-and-stop` (Revit write custody, ADR 0050 open-outcome physics, Stop cancellation, Family Foundry `confirmedRetirement`)
  - `w2-homes-and-settings` (Aperture error honesty, `home-apply.ts` crash safety, `home_write.seq` undo, logical path `CHECK`)
  - `w3-shell-boot-and-globals-purge` (unified Layer boot graph, global deletion, desktop tool quarantine for `@pe/browser` / scrapers / RHVAC)
  - `w1a-p3-auth-and-pin` (`p3` 4-role auth scope, T3→Pea principal propagation, pinned Windows runtime archive)
- **Routine slices:** trailing `purger` tip review + mechanical gates.

## Decision log

- **2026-12-12 (owner):** Defer `alchemy` until Cloud Phase; keep `@pe/browser` (ignore missing `/pe/browser/agent`) and Revit web scrapers behind local desktop ports; keep −40K prod LOC floor spirit; zero mocked unit tests; no API shape is sacred; autonomous pivot authority granted to `root` + Fable; doubt & re-phase `MAP.md` before writing code.
- **2026-12-12 (root + Fable kickoff re-phase):** Pivoted from Wave-1-collapse-in-place → Wave-2-extract to **Ports-First, Rebuild Once** (Waves 1A/1B → 2 → 3 → 4) to eliminate rewriting `ActionJournal`, `RevitFleet`, `History/Cache`, and HTTP doors twice and to make Gate 3 every Wave 2 writer's fast dev loop. Refined 7 ports → **5 narrow ports + Effect 4.2 built-ins (`Clock`/`Tracer`) + `HostConfig` + explicit `HostContributions` extension seam** (moving `RunRegistry` Stop enforcement into non-swappable core policy). Re-baselined slice LOC estimates to ground truth and launched a parallel spike on 5 unbudgeted LOC levers; logged honest LOC reality check in `OWNER-QUEUE.md`.

### Approved Crusade Stance Table

Rooted on Linux `ext4` (`windows-desk` dispatched via exit-5 `NEEDS`).
**Model priority order:** `neon`, `opus`, `fable`, `sol` (`sol` ONLY as `integrator` and/or mechanical slogs).

| Standing Role / Tier | Model | Effort | Why |
|---|---|---|---|
| `root` | `gemini-4-neon` | `high` | Plan-doubt, wave sequencing, re-phasing, autonomous pivots |
| `thinking-partner` | `claude-fable-5-2` (`claudeAgent`) | `high` / `medium` | Standing non-rationed partner for clean-sheet redesigns & second opinions |
| `integrator` | `gpt-6.2-sol` (`codex`) | `high` | Disciplined merges, `verify` runs, red classification, Windows/Sandbox drives |
| `purger` | `claude-opus-5-5` (`antigravity`) | `high` | Independent cross-family tip audits, mutation kills, High-Stakes Triad cold reads |
| `driver` | `gemini-4-neon` (`antigravity`) | `high` | Real Chromium & `windows-desk` journey proofs (`ROWS.md`) |
| `implementor` (per wave) & primary writers | `gemini-4-neon` / `claude-opus-5-5` | `high` | High-agency architecture, deletions, Effect Layer extraction, product adapters (Fable `medium` on tricky clean-sheet seams; Sol `high` only on mechanical slogs) |
