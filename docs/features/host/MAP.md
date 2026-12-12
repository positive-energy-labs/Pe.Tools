# Portable Effect Host Core & −40K Floor Map

> Live effort map for `portable-host-core-20261212`.
> **Baseline:** `origin/main` @ `e8ccf85cc`, immediately after Wave 0 merges three completed pre-req branches (`fix/pinned-t3-runtime` `6efb58240`, `proof/windows-msi-sandbox-0742` `ac2210402`, and `cleanup/opinionated-test-purge` `f814c4596`, which already removed **−99,723** mocked test LOC).
> **Companion ADR:** [ADR 0072](../../adr/0072-portable-effect-host-core.md) (plus [ADR 0067](../../adr/0067-sqlite-substrate-and-t3-plugin-host.md), [ADR 0068](../../adr/0068-post-foundation-refinements.md), [ADR 0070](../../adr/0070-hybrid-tactile-ui-base.md), [ADR 0071](../../adr/0071-stateless-reads-real-scope-work-and-active-work-route.md)).
> **Net prod LOC target:** **−38K to −41K net prod LOC** (collapsing the host runtime stack from ~79.9K → ~40K–42K prod LOC and TS platform `src` from ~149K → ~108K–111K) while keeping 100% of MEP products, `@pe/browser`, Revit web scrapers, Timeline/History (`?at=`), and `@pe/ui`.

## Nouns and invariants

- **Delete before you wrap ("No Both Exist"):** Shrink duplicated host machinery in Wave 1 before sealing `@pe/host-core` behind Effect v4 Layers in Wave 2. Never wrap dead or bloated paths in clean ports.
- **Zero product capability loss:** Preserve all five MEP products (`fans`, `ducts`, `duct-systems`, `rooms`, `takeoffs`), Family Foundry, Schedules, shared Human+Pea `Work` + undo, `One Find`, 3D `scene/`, `revit.js`, `teach*`, Timeline/History (`?at=`), `@pe/ui` tactile components, **`@pe/browser`**, and **Revit web scrapers** (the last two live cleanly as local desktop tool adapters in `ts/apps/host`, never imported by `@pe/host-core`).
- **Four uncheatable portability gates in `verify`:**
  1. **Gate 1 (`tsc` zero-Node core):** `ts/packages/host-core` compiles with `"types": []` and zero Node-only deps.
  2. **Gate 2 (neutral bundle):** bundling `@pe/host-core` + all `ts/products/*/host` with `--platform=neutral` fails on any transitive `node:fs`/`http`/`async_hooks`/`child_process`/`os`/`sqlite` import.
  3. **Gate 3 (two-instance in-process harness):** two independent `@pe/host-core` instances boot and run concurrently in one JS process on `InMemoryTestLayer` (`:memory:` SQLite, `MemCAS`, `FakeRevitTransport`, `TestClock`) with loopback `fetch` throwing—proving zero globals, zero self-HTTP, and two real implementations for every port with zero `vi.mock`.
  4. **Gate 4 (data & Drizzle ratchets):** oxlint bans raw SQLite `.prepare()` and `hostPeDb()` in `@pe/host-core`; SQL `CHECK` on `pe.db` forbids OS path prefixes (`C:\`, `G:\`, `\`); a compile-only `tsc` probe checks `AuthorityDb` against Cloudflare DO SQLite's structural interface.
- **No mocked unit tests:** Prove invariants via pure domain math tests, mechanical guards/types, the Gate 3 in-memory host harness, real built `p3` + real Chromium + real SQLite crash loop on Linux, and live Revit 2026 + Windows Sandbox MSI on `windows-desk`.
- **Two-repo custody (`positive-energy-labs/p3`):** Wave 1's auth/principal fix updates `p3` (`t3-pe/foundation-closeout-20261209` or successor branch), publishes a new pinned `t3-runtime-<sha>` archive, and bumps `product.payloads.json` cleanly—never relying on an unpushed local fork.
- **Honest LOC budget (keeping `@pe/browser` and Revit web scrapers):**
  - Wave 1 collapses (`RevitFleet` −9.8K, `ActionJournal` −3.3K, Heavy-Read Cache vs History + `POST /pe/reading` −8.9K, single-pass HTTP + `family-actions` + `StateCell` + `@pe/ui` overlay cleanup −7.2K, Wave A/B fixes −0.4K) = **−29.6K**
  - Wave 2 portable core + kills (`@pe/host-core` & global deletion −2.2K, in-proc `/pe/mcp` + no ALS/loopback −6.9K, Effect `ReadDoor` + 5 product `host/` adapters −1.8K, Gates 1–4 harness +0.9K) = **−10.0K**
  - Wave 3 real browser harness absorption = **+0.4K**
  - **Planned net total:** **−39.2K prod LOC** (never drop data-integrity guards to chase the line target).

## Ordered deletable slices

Wave: 0 w0-land-prereqs
Wave-Status: 0 PENDING
Estimate: w0-land-prereqs 2h 0L 0

Wave: 1 w1-revit-fleet w1-action-journal-pe-db w1-history-cache-split w1-security-durability-fixes w1-http-and-products-trim
Wave-Status: 1 PENDING
Estimate: w1-revit-fleet 5h 9800L -
Estimate: w1-action-journal-pe-db 4h 3300L -
Estimate: w1-history-cache-split 4h 8900L -
Estimate: w1-security-durability-fixes 4h 400L -
Estimate: w1-http-and-products-trim 5h 7200L -

Wave: 2 w2-core-package-and-ports w2-mcps-inproc-no-als w2-effect-read-door-and-products w2-mechanical-gates
Wave-Status: 2 PENDING
Estimate: w2-core-package-and-ports 6h 2200L -
Estimate: w2-mcps-inproc-no-als 4h 6900L -
Estimate: w2-effect-read-door-and-products 5h 1800L -
Estimate: w2-mechanical-gates 4h 900L +

Wave: 3 w3-linux-real-harnesses w3-windows-live-proof
Wave-Status: 3 PENDING
Estimate: w3-linux-real-harnesses 3h 400L +
Estimate: w3-windows-live-proof 3h 0L 0

### Wave 0 — Merge Completed Pre-Reqs & Codify Real-Harness Proof Policy

| Slice | Status | Disjoint File Set | Falsifier | Observed Paths |
|---|---|---|---|---|
| `w0-land-prereqs` | `pending` | Merge `fix/pinned-t3-runtime` (`6efb58240`), `proof/windows-msi-sandbox-0742` (`ff418c3cd`, `ac2210402` minus deleted unit-test hunks), and `cleanup/opinionated-test-purge` (`f814c4596`) into crusade base; `AGENTS.md`, `.agents/skills/execute/SKILL.md`, `.agents/skills/crusade/SKILL.md`, `docs/ARCHITECTURE.md`, stale finished `docs/features/{substrate,ducts,pages,param-tables,spatial,takeoffs}/MAP.md` | (1) Single clean base commit passes `pnpm --dir ts verify` and portable `.NET` build/tests with zero merge regressions (`InstalledTray` `--show-tray` fix, recovered Revit PID adoption fix, pinned `p3` runtime cache, and −99.7K test purge all intact). (2) `AGENTS.md`, `execute`, and `crusade` explicitly ban mocked unit tests (`vi.mock`/jsdom/snapshot theater) and codify real-harness proof on Linux (`p3` + Chromium + SQLite crash loop + Gate 3 in-memory host) with Revit/MSI deferred to `windows-desk`. (3) Stale finished `MAP.md` files swept (promoting only durable rejected paths) and broken links in `docs/ARCHITECTURE.md` fixed. | `AGENTS.md`, `.agents/skills/execute/SKILL.md`, `.agents/skills/crusade/SKILL.md`, `docs/ARCHITECTURE.md`, `ts/apps/host/src/sdk-dispatch.ts`, `dotnet/Pe.Host.Tray/InstalledTray.cs` |

### Wave 1 — Collapse Host Bloat & Close Wave A/B Truth Defects (Shrink Before Wrap)

| Slice | Status | Disjoint File Set | Falsifier | Observed Paths |
|---|---|---|---|---|
| `w1-revit-fleet` | `pending` | `ts/apps/host/src/{sdk-bridge.ts,sdk-bridge-discovery.ts,sdk-bridge-transport.ts,sdk-dispatch.ts,native-wire.ts,instances-actions.ts}`, `ts/packages/host-internal/src/bridge.ts`, `ts/scripts/codegen-revit-ops.ts` (or existing catalog generator) | (1) Four overlapping 5s SDK pollers + 1.6K shadow queue collapse into one SSE-driven `RevitFleet` over a narrow `RevitTransport` wire seam (~50L local loopback + PID discovery isolated at the bottom), preserving idempotent `requestId`, `GET /op/:id` recovery, `VerifiedNativeEvidence`, and explicit session targeting. (2) One generated typed `RevitOps` Effect client replaces untyped `bridge.invoke("string", unknown)` across host callers. (3) Net deletion ~9.8K prod LOC; `pnpm codegen:check` and host boundary harnesses stay green. | `ts/apps/host/src/sdk-bridge.ts`, `ts/apps/host/src/sdk-bridge-transport.ts`, `ts/apps/host/src/sdk-dispatch.ts`, `ts/packages/host-internal/src/bridge.ts` |
| `w1-action-journal-pe-db` | `pending` | `ts/apps/host/src/{action-journal.ts,journal-rows.ts,control.ts,runs.ts}`, `ts/packages/host-contracts/src/journal*`, `ts/apps/host/scripts/pe-db-crash-loop.ts` | (1) `ActionJournal` collapses (~3.4K → ~900L) directly onto `pe.db` `command`/`op_attempt` Drizzle rows with Work retirement pre-declared as data at admission (verifying `family-actions.ts` `confirmedRetirement` preserves cell-level safety across restart). (2) Fixes the live **Stop** defect proven in Step 1 (`dev-pea-native-stop-receipt.json`) and closes the `workCallerRefusal` gap so `caller.kind === "pea"` checks `RunRegistry` open-run/Stop state and cancels/blocks in-flight or queued Revit writes cleanly. (3) `pe-db-crash-loop` passes with 0 false answers and net deletion ~3.3K prod LOC. | `ts/apps/host/src/action-journal.ts`, `ts/apps/host/src/control.ts`, `ts/apps/host/src/journal-rows.ts`, `ts/apps/host/scripts/pe-db-crash-loop.ts` |
| `w1-history-cache-split` | `pending` | `ts/apps/host/src/{native-recording.ts,reads/history.ts,reads/history-routes.ts,reads/reading-stream.ts}`, `ts/packages/host-internal/src/{input-recording.ts,kept-captures.ts,sqlite/cache-readings.ts}`, `ts/apps/web/src/work/{environment-state.ts,history-rail.tsx}` | (1) Splits **Digest-Keyed Heavy-Read Cache** (`cache.db` + CAS for 3D Space, Loaded Families, future heavy reads) cleanly from **SQLite Checkpoint History** (`?at=` read-only view + compare-now), shrinking ~8.3K → ~900L with zero read-path latency regression. (2) Deletes zombie `POST /pe/reading` streaming path and the disagreeing browser dep table in `environment-state.ts`, leaving `POST /pe/reads/value` as the single read door. (3) Net deletion ~8.9K prod LOC; `history-wal-crash` harness green. | `ts/apps/host/src/native-recording.ts`, `ts/apps/host/src/reads/history.ts`, `ts/apps/web/src/work/environment-state.ts` |
| `w1-security-durability-fixes` | `pending` | `p3` (`apps/server/src/auth/EnvironmentAuth.ts`, `server.ts`, `ProviderSessionManager.ts`) + `product.payloads.json` runtime pin; `ts/apps/host/src/{request-identity.ts,aperture-gateway.ts,home-apply.ts,tiered-settings.ts}`, `ts/packages/host-internal/src/sqlite/{pe-db.schema.ts,pe-db.migrations.ts}` | (1) `p3` checks `environment:maintain` (not `relay:configure`) for `owner`, propagates initiating principal into Pea MCP turns so a paired read-only `client` cannot escalate to Pea write authority, and pins turn attribution per MCP hop without live-turn drift; rebuilt `p3` archive published and pinned in `product.payloads.json`. (2) Aperture Save/Clear writes tier files *before* mutating T3 settings so errors never claim "Nothing changed" after mutating state. (3) `home-apply.ts` stages temp files on first-save too and retracts `home_write` on rename failure; `tiered-settings.ts` keys undo/timeline off integer `home_write.seq` (fixing `A → B → A` hidden saves). (4) `home_write` stores portable logical `{ tier, homeId, relPath }` only, guarded by a SQL `CHECK` constraint forbidding `C:\`, `G:\`, or `\`. | `ts/apps/host/src/request-identity.ts`, `ts/apps/host/src/aperture-gateway.ts`, `ts/apps/host/src/home-apply.ts`, `ts/apps/host/src/tiered-settings.ts`, `ts/packages/host-internal/src/sqlite/pe-db.schema.ts` |
| `w1-http-and-products-trim` | `pending` | `ts/apps/host/src/{pe-routes.ts,family-actions.ts}`, `ts/products/families/` (or owning product folder), `ts/apps/web/src/{routes/,work/sheet.tsx,work/file-editor.tsx,shell/navigation.tsx}`, `ts/packages/ui/src/` | (1) Collapses multi-pass `/pe/*` routing in `pe-routes.ts` to single-pass and moves `family-actions.ts` out of core host into its product adapter. (2) Completes host-computed 7-axis `StateCell` across the remaining 4 routes (7/7 parity) and deletes duplicate browser cell-projection & Settings draft-basis glue. (3) Unifies `@pe/ui`'s duplicate overlay stacks (retiring native vs `@ui-sdk` `popover="manual"` split + `data-slot` collision), fixes `FileEditor`'s dependency-less `useEffect` and Place cross-window close/patch races, and widens CSS/Tailwind repo-guards beyond `packages/ui/src`. (4) Net deletion ~7.2K prod LOC; `ui-ground.guard.test.ts` and `boot-smoke.ts` green. | `ts/apps/host/src/pe-routes.ts`, `ts/apps/host/src/family-actions.ts`, `ts/apps/web/src/work/sheet.tsx`, `ts/apps/web/src/work/file-editor.tsx`, `ts/packages/ui/src/` |

### Wave 2 — Extract `@pe/host-core`, Kill Loopback/ALS, Convert 5 Product Host Adapters & Flip On Gates 1–4

| Slice | Status | Disjoint File Set | Falsifier | Observed Paths |
|---|---|---|---|---|
| `w2-core-package-and-ports` | `pending` | `ts/packages/host-core/` (new package, `"types": []`, zero Node deps), `ts/apps/host/src/{host-program.ts,plugin.ts,host-ownership.ts,content-roots.ts,action-dispatch.ts,pe-services.ts,local/}`, `ts/packages/host-internal/src/{sqlite/,cas/store.ts,home-files.ts}`, `ts/pnpm-workspace.yaml` | (1) `ts/packages/host-core` owns all portable business services (`WorkService`, `ActionJournal`, `FactFeed`, `ReadDoor`, `Homes/Pods/Settings`, `AdmissionPolicy`, Web-Standard HTTP/WS/`/pe/mcp` doors) over the 7 Effect v4 bottom ports (`AuthorityDb`, `CacheDb`, `BlobStore` async Effect, `ContentStore`, `RevitTransport`, `AuthPrincipal`, `RuntimeEnv`). (2) One shared Layer boot graph serves both `host-program.ts` and `plugin.ts` (zero optional-service runtime throws). (3) Import-time `hostOwnership`, global `hostPeDb()`, global `hostState()`, `action-dispatch.ts`, and module-level mutable Maps in `control.ts`, `content-roots.ts`, `work-timeline.ts`, and `home-files.ts` are deleted. (4) `@pe/browser` and Revit web scrapers remain intact and wired cleanly as local desktop tool adapters in `ts/apps/host/src/local/` behind extension ports, with zero imports from `@pe/host-core`. | `ts/apps/host/src/host-program.ts`, `ts/apps/host/src/plugin.ts`, `ts/apps/host/src/host-ownership.ts`, `ts/packages/host-internal/src/sqlite/pe-db.ts`, `ts/packages/host-internal/src/cas/store.ts` |
| `w2-mcps-inproc-no-als` | `pending` | `ts/packages/mcps/src/`, `ts/apps/host/src/mcp-route.ts`, `ts/packages/runtime/src/invocation-context.ts`, `ts/packages/host-core/src/mcp/` | (1) `/pe/mcp` calls `@pe/host-core` Effect services directly on the same fiber with fiber-scoped `RequestIdentity`. (2) Deletes in-host `AsyncLocalStorage`, `als-crossing`, all 14 same-process `fetch("http://127.0.0.1:...")` call sites in `packages/mcps`, in-host `contextFetch`/`hostFetch`, and disk outbox hacks (keeping `contextFetch` strictly for out-of-proc `pea` CLI, and keeping offline `local-docs.ts` + Revit web scrapers intact behind the local docs tool adapter). (3) Net deletion ~6.9K prod LOC. | `ts/apps/host/src/mcp-route.ts`, `ts/packages/mcps/src/`, `ts/packages/runtime/src/invocation-context.ts` |
| `w2-effect-read-door-and-products` | `pending` | `ts/packages/host-core/src/reads/`, `ts/apps/host/src/builtin-inputs.ts` (delete), `ts/packages/host-internal/src/{product.ts,reads/evaluator.ts}` (collapse/delete), `ts/packages/runtime/src/{demand.ts,route-workspace.ts}`, `ts/products/{fans,ducts,duct-systems,rooms,takeoffs}/host/src/` | (1) `ReadDoor` and all 5 thin `products/*/host` read/command adapters run as native Effect handlers: read handlers require only read-only services (compile error if a read invokes `RevitWrite` or `WorkWrite`) and auto-record canonical `FeedDep`s into a fiber-scoped `Ref`; shared flights dedupe via `Deferred` + `Scope`. (2) Deletes `builtin-inputs.ts` (`runPods` Promise wrappers), Promise `reads/evaluator.ts`, and manual `runtime/demand.ts`. (3) Pure MEP math in `ts/products/*/domain` stays 100% pure synchronous TypeScript and `contract/` stays Zod. (4) Net deletion ~1.8K prod LOC. | `ts/apps/host/src/builtin-inputs.ts`, `ts/packages/host-internal/src/reads/evaluator.ts`, `ts/packages/host-internal/src/product.ts`, `ts/products/fans/host/src/` |
| `w2-mechanical-gates` | `pending` | `ts/scripts/verify.ts`, `ts/scripts/oxlint-boundaries.js`, `ts/tests/repo-guards/src/`, `ts/packages/host-core/tests/two-instance-portability.test.ts`, `ts/packages/host-core/tests/do-sqlite-compat.typecheck.ts` | (1) **Gate 1:** `ts/packages/host-core/tsconfig.json` enforces `"types": []` and zero Node deps in `verify`. (2) **Gate 2:** neutral bundle script (`esbuild`/`rolldown --platform=neutral`) bundles `@pe/host-core` + all 5 `products/*/host` in `verify` and fails on any transitive Node builtin leak. (3) **Gate 3:** `two-instance-portability.test.ts` boots Host A and Host B concurrently in one process on `InMemoryTestLayer` with `globalThis.fetch` throwing on `127.0.0.1`, proving zero cross-contamination and exercising real HTTP, `/pe/mcp`, WS `/feed`, two-guard held actions (`synchronize`/`discard`), single-use receipts, mid-write `RevitTransport` disconnect recovery, `A → B → A` settings undo, paired-client write refusal, and Stop cancellation with zero `vi.mock`. (4) **Gate 4:** oxlint bans `.prepare()`/`hostPeDb()` in `@pe/host-core`, `pe.db` `CHECK` rejects OS paths, and `do-sqlite-compat.typecheck.ts` proves `AuthorityDb` compiles against DO SQLite's structural interface. | `ts/scripts/verify.ts`, `ts/scripts/oxlint-boundaries.js`, `ts/tests/repo-guards/src/` |

### Wave 3 — Real End-to-End Proofs & Cold-Read Closeout

| Slice | Status | Disjoint File Set | Falsifier | Observed Paths |
|---|---|---|---|---|
| `w3-linux-real-harnesses` | `pending` | `ts/tests/e2e/`, `ts/apps/host/scripts/pe-db-crash-loop.ts`, `ts/scripts/verify.ts` | (1) Absorbs Step 2's browser invariants into real Chromium `boot-smoke.ts` / `ts/tests/e2e/`: dev-proxy `/actions/cancel` forwarding, bare `/find` outside WebView2 firing zero requests, theme boot parity + WebView2 auto-yield, and `FileEditor` real conflict save against a real host. (2) Full Linux `pnpm --dir ts verify` passes with Gates 1–4, real built `p3` (`0072` pin), real Chromium, and real SQLite crash loop all green. | `ts/tests/e2e/`, `ts/apps/host/scripts/pe-db-crash-loop.ts` |
| `w3-windows-live-proof` | `pending` | `tools/acceptance.py`, `tools/release-sandbox/`, `docs/features/host/LEDGER.md`, delete `docs/features/host/MAP.md` on close | (1) On `windows-desk`: real Revit 2026 acceptance drive passes Pea write with `thread:turn` receipt, **live Stop aborting/blocking mutation** (fixing Step 1's red witness), Fans write, explicit session targeting, History `?at=` + compare-now, and `One Find`. (2) Clean Windows Sandbox MSI install + `0.7.41 → next` MajorUpgrade passes (0 consoles, 0 `/_t3/pair` locally, 0 stragglers, `InstalledClosure` hash match). (3) Non-author cold-read review confirms Gates 1–4 are wired in `verify` with zero bypasses and records final net LOC delta in `docs/features/host/LEDGER.md`. | `tools/acceptance.py`, `tools/release-sandbox/`, `docs/features/host/LEDGER.md` |

## Deletion criteria

- Delete `docs/features/host/MAP.md` once Waves 0–3 close (promoting any durable `Tried & rejected` findings into `docs/features/host/LEDGER.md`).
- Effort closes **only** when:
  1. All **4 mechanical portability gates** (zero-Node `tsc`, `--platform=neutral` bundle, Two-Instance In-Process Harness with poisoned loopback `fetch`, Drizzle-only + no-OS-paths + DO-typecheck ratchets) are wired and green in `pnpm --dir ts verify`.
  2. Net production LOC across the host/platform stack is verified down by **~38K–41K LOC** (or any variance is honestly explained without dropping data-integrity guards), while preserving 100% of MEP products, `@pe/browser`, Revit web scrapers, Timeline/History (`?at=`), and `@pe/ui`.
  3. All Wave A/B security & durability defects—including the live Revit **Stop** bug proven in Step 1—are proven fixed on real Linux and `windows-desk` lanes (zero mocked unit tests added).
  4. Non-author cold-read sign-off verifies zero bypasses around Gates 1–4 and confirms the new pinned `p3` runtime archive is published and hash-verified.

## Risk tier per surface

- **High-Stakes Triad (non-author review before landing):**
  - `w1-action-journal-pe-db` (Revit write custody, ADR 0050 open-outcome physics, Stop cancellation, Family Foundry `confirmedRetirement`)
  - `w1-security-durability-fixes` (`p3` 4-role auth scope, T3→Pea principal propagation, Aperture error honesty, `home-apply.ts` crash safety & `home_write.seq` undo)
  - `w2-core-package-and-ports` (`@pe/host-core` 7-port seam, Drizzle-only `AuthorityDb`, async `BlobStore`, desktop tool quarantine for `@pe/browser` & web scrapers)
- **Routine slices** (`w1-revit-fleet`, `w1-history-cache-split`, `w1-http-and-products-trim`, `w2-mcps-inproc-no-als`, `w2-effect-read-door-and-products`, `w2-mechanical-gates`): trailing `purger` tip review + mechanical gates.

## Decision log

- **2026-12-12 (owner):** Defer the `alchemy` npm package until the Cloud Phase starts; build the Effect v4 Portable Host Core now so a future Cloudflare Durable Objects + R2 + Remote Revit Relay backend lands in ~2K–3.5K LOC of bottom adapters.
- **2026-12-12 (owner):** Keep `@pe/browser` (core future Pea capability; may later swap to T3's browser tooling) and keep the Revit web scrapers in `packages/mcps` (valuable once Pod APIs/structures are codified), isolating both cleanly as local desktop tool adapters outside `@pe/host-core`.
- **2026-12-12 (owner):** Keep the `−40K` prod LOC collapse spirit intact across the Host Core and portable cutover (~38K–41K net prod LOC target on top of Step 2's −99.7K mocked test purge).
- **2026-12-12 (owner):** No mocked unit tests; codify real-harness proof (Linux: built `p3` + Chromium + SQLite crash loop + Gate 3 in-memory host; Windows: live Revit + Sandbox MSI) in `AGENTS.md`, `execute`, and `crusade`.

- **2026-12-12 (owner):** No API shape is sacred—at the first sign of fighting the system, Fable or Neon designs the replacement shape directly. Autonomous pivot authority is granted without waiting on the owner so long as the pivot preserves the crusade's core philosophy and purpose (Portable Effect v4 Host Core, −40K floor spirit, 4 mechanical gates, zero product capability loss, keeping `@pe/browser` and Revit web scrapers).
- **2026-12-12 (owner):** Leave `@pe/browser`'s missing `/pe/browser/agent` route untouched for now; keep `@pe/browser` intact behind the local desktop tool port. Skip normal-machine `0.7.42` MSI install until Wave 3 delivers a clean MSI with Stop, auth, and portable-core fixes.
- **2026-12-12 (owner):** Root's first job on kickoff is to doubt this plan thoroughly with Fable and re-phase waves/slices for maximum efficiency before writing code. Agents may adjust repo/dev tooling as needed to unblock themselves.

### Approved Crusade Stance Table

Root the crusade on a **Linux `ext4` checkout** (dispatching `windows-desk` rows and Windows staging via exit-5 `NEEDS` requests; an interactive `windows-desk` host stays online for the entire crusade).

**Model priority order (most used → least used):** `neon`, `opus`, `fable`, `sol` (`sol` only as `integrator` and/or mechanical slogs).

| Standing Role / Tier | Model | Effort | Why |
|---|---|---|---|
| `root` (coordinator & architect) | `gemini-4-neon` | `high` | Owns plan-doubt kickoff, wave sequencing, re-phasing, and autonomous pivots |
| `thinking-partner` (standing design & "good enough" check) | `claude-fable-5-2` | `medium` / `high` | Consistent, non-rationed thinking partner to zoom out, challenge direction, design clean replacements, and second-opinion sign-offs |
| `implementor` (primary core, Effect Layers, cuts & redesigns) | `gemini-4-neon` / `claude-opus-5-5` | `high` | High-agency architecture, large deletions, Effect Layer extraction, and product adapters |
| `implementor` (deep design / tricky refactors when needed) | `claude-fable-5-2` | `medium` | Clean-sheet API replacements when fighting an existing shape |
| `integrator` & mechanical slogs | `gpt-6.2-sol` | `high` | Disciplined merges, `verify` runs, mechanical wiring/slogs, and Windows/Sandbox drives |
| `purger` (High-Stakes Triad cold-read & tip audit) | `claude-fable-5-2` / `claude-opus-5-5` | `medium` / `high` | Independent non-author falsification of Gates 1–4 and safety seams |
