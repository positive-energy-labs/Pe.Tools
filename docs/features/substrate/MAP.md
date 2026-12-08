# Foundation Floor Map

> Live effort map for Crusade `foundation-floor-20261208` (post-`one-surface-20261208`; Waves 0–1 `arch-floor-20261206` and Wave 2 `one-surface-20261208` completed).
> **Pe.Tools baseline:** post-`one-surface-20261208` (`20a78a22`, 412.2K prod / 147.7K test / 28.1K gen = 587.9K LOC) once merged to `main`
> **Pe.Revit.Sdk baseline:** `master` @ `b2641425` (`0.1.0-beta.242`)
> **T3 Code reference:** `.explore/t3code` @ `6bec332fca` (`v0.1.13`)
> **Companion ADR:** [docs/adr/0067-sqlite-substrate-and-t3-plugin-host.md](../../adr/0067-sqlite-substrate-and-t3-plugin-host.md)
> **Updated manifesto:** `.artifacts/library-floor/ARCHITECTURE-MANIFESTO-DRAFT.md`

## Nouns and invariants

- **Zero product capability loss:** Preserve 100% of MEP tools (`Fans`, `Ducts`, `Duct-Systems`, `Takeoffs/Space/Partition/RHVAC`, `Family Foundry`, 3D scene), shared Human+Pea `Work` + undo (extending cleanly to Settings and Pods), `One Find` (Revit 2025/2026 WebView2; 2023/2024 browser-only), `revit.js` facsimile, `teach*`, `host-world`/TLA+, `@pe/browser`, and `.agents/skills/` (`retro`, `modern-web-guidance`, `chrome-extensions`).
- **Two hard entry gates (Gate 0):** Waves 1–3 cut over **only** if both `g0-s1-sqlite` and `g0-s2-t3-plugin` prove **both technical feasibility AND DX niceness**. Wave 0 (no-regrets cleanup) has zero overlap with Gate 0 and may run in parallel once One Surface merges to `main`.
- **Honest deletion (`Move != Delete`):** Only distinct authored production lines retired minus replacement glue count. Moves (e.g., copying `CmdTapMaker`/`Benchmarks` to Firm Drive Pods), generated code, and tests are tracked separately. Target across Waves 0–3: **~−95K to −120K net prod LOC**, **~−26K checked-in generated LOC**, and **~−40K to −49K test/guard LOC**.
- **Explicit session targeting only:** Every non-WebView call requires explicit session targeting; no implicit default session and no Revit selection chips pushed into the chat composer. Only the in-Revit WebView (`One Find` / dockable pane) defaults to its hosting Revit session.
- **SQLite + Drizzle + Immutable CAS split:** Built-in Node 26 `node:sqlite` (SQLite 3.54.1, **R-Tree** and **FTS5** verified available) via `drizzle-orm/node-sqlite` wrapped in one thin Effect service layer (raw `sql` for R-Tree/FTS5/CTEs). Two local WAL files under machine state root only: `pe.db` (authority, `synchronous=FULL`) and `cache.db` (derived, `synchronous=NORMAL`, rebuildable). Zero SQLite inside `Revit.exe` — C# writes immutable hash-named local spool files via `StoredFile` and Host ingests them. Transport-agnostic immutable SHA-256 CAS objects hold portable JSON `Work` commits, Merkle element digests, `GPK1` geometry packs, and create-only branch/siding announcements (local disk today, cloud sync later).
- **Single-server `t3-pe` plugin host:** Keep `Pe.Tools` and a thin `t3code-pe` fork (~100 LOC across calm seams only: `server.ts`, `http.ts`, `AppRoot.tsx`, `AppSidebarLayout.tsx`; zero edits to `ChatView`, `ChatComposer`, `MessagesTimeline`, `Sidebar`, `ws.ts`, `Migrations.ts`, `pnpm-workspace.yaml`). Runtime-load compiled `@pe/host-plugin` (`pe-plugin.mjs`) over Node `http`/`ws` so Effect `4.1.5` and `4.2.0` never lockstep. Keep Pe Edge PWA + MSI + slim `Pe.Host.Tray` + bare `/find` WebView2 + `@pe/browser`; embed `/_t3/?embed=pea` inside Pe's MEP-first `R4Frame` (plus `McpAppFrame` inline cards and `[Full T3 ↗]`).

### 5-Line Seam Contracts

#### Contract 1 · Local SQLite Authority (`pe.db`) & Open-Outcome Revit Custody (`g0-s1-sqlite`, `w1-pe-db`)
1. **Source of Truth:** Local `pe.db` (WAL, `synchronous=FULL`, `foreign_keys=ON`, `busy_timeout=5000`) owned exclusively by the single Host process via `drizzle-orm/node-sqlite` wrapped in one Effect service; one discard-epoch fence file sits outside `pe.db` to keep command admission closed if `pe.db` is ever discarded.
2. **Identity Key:** Monotonic `host_fact.seq` for global publication order; `subject(kind, scope_key)` + `revision` for Work optimistic concurrency; caller-minted `command.id` + `intent_sha` + SDK `op_attempt.id` + `OpenFence` for native writes.
3. **Effect Stamper & Durability:** `command` + `op_attempt` SQL `CHECK` constraints forbid `state='refused'` once `dispatched_ms IS NOT NULL` and forbid native `succeeded`/`failed` without `evidence_sha`. Boot marks prior-incarnation `dispatched` attempts `open` — zero automatic redelivery (ADR 0050). `Save As` rekeys `subject` + `place` + `document_lineage` in one transaction.
4. **Wire/Package Boundary:** `work.get`, `work.apply`, `work.history` and `/feed?after=<seq>` are the single Work/change door for Web, Pea MCP, Settings (`sink='home-file'`), and Pods; T3 keeps its own `t3.db` and joins only by `run_ref`.
5. **Deleted Owner:** Flat-file JSONL persistence in `action-journal.ts`, `route-document-store.ts` (`pending-work-moves.json`, `landed-*.json`), `route-workspace.ts` / `work-journal.ts` file folds, `host-log.ts` duplicate log, and non-authored `store.ts` state kinds.

#### Contract 2 · Derived Cache (`cache.db`), Immutable CAS & Smart Script-Queue Eviction (`w1-cache-cas`)
1. **Source of Truth:** Immutable SHA-256 CAS objects (`blobs/sha256/<aa>/<sha>`) own portable Design Intent (`Work` JSON commits) and Witnessed Model State (Merkle element digests, `GPK1` geometry packs, create-only branch/siding announcements); `cache.db` (WAL, `synchronous=NORMAL`) is a purely rebuildable local index over them.
2. **Identity Key:** Physical element identity (`UniqueId` + `VersionGuid` + SDK `Source`) for model history (`model_line`, `model_version`, `element_span`); `(snapshot_id, instance_uid, unique_id)` + `rtree` 3D bbox for spatial reads; 4 typed predicates (`value`, `members` old+new bounds, `exists`, `epoch`) for `job_dep`.
3. **Effect Stamper & Durability:** C# writes immutable hash-named local spool files via `StoredFile` off the Revit thread (surviving host downtime); Host ingests idempotently into `cache.db`. Queue eviction evaluates predicates to `equal | different | unknown` — reusing deterministic reads, superseding stale calculations, and **never** coalescing writes.
4. **Wire/Package Boundary:** `DocShadow` RAM cache and `LinkedGeometryStore` `GPK1` packs + native tripwire stay in C# (zero SQLite in `Revit.exe`); `ElementDigestOps` and spatial/siding queries run against `cache.db` even with Revit closed.
5. **Deleted Owner:** `SyncDigestStore.cs` file-lock spin, gzip delta chain, compaction, and orphan cleanup; `observation-files.ts` / `retained-readings.ts` / `retained-basis.ts` file scans; `pe.state` duplicate Pod Page event reducer.

#### Contract 3 · Plain TanStack Router + `useWork()` Client Shell (`w2-non-editing`, `w2-use-work`)
1. **Source of Truth:** `pe.db` owns `subject` revisions and `host_fact.seq`; TanStack Router owns URL routing; each route component owns its React rendering.
2. **Identity Key:** `(work_key, revision)` + global integer `seq` (replacing 6-domain `ShellCut` basis vectors).
3. **Effect Stamper & Durability:** `useWork(binding, tool)` fetches snapshot `{ doc, revision, seq }`, subscribes to `/feed?after=<seq>`, and posts `work.apply` with `expectedRevision`; cursor gap triggers clean re-snapshot.
4. **Wire/Package Boundary:** Route-to-host communication uses typed HTTP + `/feed` SSE; `teach*` (`TeachingLayoutView`) and `revit.js` mount directly without Route-Kernel wrappers.
5. **Deleted Owner:** `typed-mount.ts`, `places-navigation.tsx`, `work-feed-client.ts`, `shell-state.ts` cut-vector machinery, `agent-contracts/route-*` admission graphs, and `@pe/web-kernel` non-scene kernel wrappers.

#### Contract 4 · Single-Server `t3-pe` Plugin Host & Embedded Conversation (`g0-s2-t3-plugin`, `w3-t3-server`, `w3-t3-embed`)
1. **Source of Truth:** `t3-pe` owns the single HTTP/WS listener, auth, Tailscale Serve, Guest Share, peer pairing, provider drivers, and thread persistence (`t3.db`); Pe plugin owns `/pe/bridge`, `/pe/mcp`, `/pe/*`, `/work/*`, `/pages/*`, `/find`, and `pe.db`/`cache.db`.
2. **Identity Key:** Authenticated T3 caller + `run_ref` (`thread:turn`) joined to Pe `command.run_ref` / `host_fact.run_ref`; explicit session ID on every Pe tool call (zero implicit defaults outside in-Revit WebView).
3. **Effect Stamper & Durability:** Pe's `/pe/bridge` and `/pe/mcp` routes register on the raw Node `http.Server` (`server.ts:397`) before T3 migration 503 gates; Revit writes settle solely on native SDK `OpAttempt` evidence.
4. **Wire/Package Boundary:** Runtime dynamic `import(T3CODE_PLUGIN_ENTRY)` passes plain Node `http`/`ws` + ~60-line JS bridge (zero shared Effect types between T3's `4.1.5` and Pe's `4.2.0`). Same-origin `<iframe src="/_t3/?embed=pea">` passes only `/pe/*` link navigation, theme sync, and global chords (`Ctrl+K`, `Alt+/`) — **no composer selection chips**.
5. **Deleted Owner:** `host/src/engine/*` (10.5K), `web/src/chat/*` (4.0K), `web/src/workbench/*` (5.4K), `host/src/chat-browser*.ts` (1.2K), and duplicate `machine`/`share`/`device-routes`/`telemetry` fleet (`~8.5K` net).

#### Contract 5 · Direct UI Primitives, Lean Swatch & CodeMirror 6 (`w0-kit-editor`)
1. **Source of Truth:** `@base-ui/react`, `cmdk`, `@tanstack/react-table` + `@tanstack/react-virtual`, Tailwind v4, and **CodeMirror 6** own interactive primitive mechanics; `base.css` owns house tokens; `/design-system` owns the single browsable swatch; `teach*` owns tutorial overlays; `revit.js` owns Revit UI facsimiles.
2. **Identity Key:** Native DOM / Base UI / TanStack Table / CodeMirror state — zero custom global overlay or cell-staging registries in `@pe/kit`.
3. **Effect Stamper & Durability:** CodeMirror 6 JSON/code editor validates against the single C#-owned JSON Schema (Ajv diagnostics mapped to editor ranges) and edits authored files through `useWork()`.
4. **Wire/Package Boundary:** `@pe/kit` exposes only thin styled primitives, `teach*`, and the CodeMirror 6 editor component.
5. **Deleted Owner:** `@pe/kit` `pane-resize`/`graph-layout`/`cell*`/`master-table` (`tanstack-adapter.ts`)/`popover-internal`/`lang.css` bloat; 50 fake-world `/design-system` specimens, HTML demos, prod-in-`src` fixtures; `packages/schema-core` + `web/src/lib/schema-to-field-render`.

## Ordered deletable slices

### Gate 0 — Feasibility & DX Spikes (Must Pass Before Waves 1–3)

| Slice | Wave-Status | Machine | Disjoint File Set | Falsifier | Observed Paths |
|---|---|---|---|---|---|
| `g0-s1-sqlite` | `pending` | Windows desk | Throwaway spike branch: Drizzle `node:sqlite` store behind `ActionJournal` load/commit + R-Tree/FTS5 probe | Existing 8 journal suites pass unchanged; 1,000-kill crash loop (incl. ADR 0050 landed-write/lost-reply) yields 0 false answers; p99 commit `< 15 ms`; single-exe host opens DB; Drizzle + Effect service DX feels clean | `ts/apps/host/src/action-journal.ts` |
| `g0-s2-t3-plugin` | `pending` | Windows desk | Throwaway `.explore/t3code` branch (~15L `server.ts` plugin hook, 1L `http.ts` `SAMEORIGIN`, ~50L `?embed=pea`) + tiny `pe-plugin.mjs` bundle | Effect `4.1.5` + `4.2.0` coexist in 1 Node process; live T3 turn calls `/pe/mcp` with explicit session; `/pe/bridge` & `/find` work; `Ctrl+K`/`Alt+/` & `/pe/*` transcript link → MEP Desk & `McpAppFrame` card & popovers at 380–440 px feel native; 0 lines in `ChatView`/`Composer`/`ws.ts` | `.explore/t3code/apps/server/src/server.ts`, `.explore/t3code/apps/server/src/http.ts`, `.explore/t3code/apps/web/src/AppRoot.tsx` |

### Wave 0 — No-Regrets Foundational Cleanup (Parallel With Gate 0 After One Surface Merges)

| Slice | Wave-Status | Machine | Disjoint File Set | Falsifier | Observed Paths |
|---|---|---|---|---|---|
| `w0-da-delete` | `pending` | Linux workbench | `dotnet/Pe.Dev.RevitAutomation/`, `dotnet/Pe.Dev.Cli/`, `dotnet/Pe.Revit.Automation.Worker/`, `dotnet/Pe.Shared.RevitAutomation/`, `dotnet/Pe.Aps/{DesignAutomation,DataManagement}/`, `product.payloads.json`, `docs/features/host/LEDGER.md` | Solution builds clean on `net48` + `net8.0`; zero dangling refs; deletion commit recorded in host ledger (`−5.6K` prod) | `dotnet/Pe.Dev.RevitAutomation/`, `dotnet/Pe.Aps/` |
| `w0-pe-app-clean` | `pending` | Windows desk | Copy `CmdTapMaker` + `Benchmarks` to `G:\Shared drives\PE Team Folder\04 PE Software Files\Pe.Tools\Pods` w/ port note; delete `AutoTag`, `Benchmarks`, `CmdTapMaker`, `CmdMep2040`, `dotnet/Pe.Revit.SettingsRuntime/` duplicate schema generator; extend `BridgeOpSchemaGenerator.cs` with value domains | `Pe.App` builds & loads on Revit 2026; Settings JSON Schema + `[FieldOptions]` parity verified (`−5.7K` net prod) | `dotnet/Pe.App/`, `dotnet/Pe.Revit.SettingsRuntime/` |
| `w0-wire-clean` | `pending` | Linux workbench | Delete `native-effect.generated.ts` + generator; move generated op catalogs to build-time `dist/`; scrub all leftover implicit session-default & composer selection-chip code outside in-Revit WebView | `vp check` + host/web/mcp suites green; grep confirms zero implicit session defaults outside `Pe.App/Find/` + `Pe.Revit.WebView/` (`−9.5K` to `−26K` gen) | `ts/packages/host-contracts/scripts/host-typegen.ts`, `ts/apps/web/src/chat/scope.ts`, `ts/apps/web/src/workbench/` |
| `w0-kit-editor` | `pending` | Linux workbench | Collapse `ts/packages/kit` custom layout/cell/`master-table`/`lang.css` onto Base UI + `cmdk` + TanStack Table/Virtual + Tailwind (keep `teach*`); add **CodeMirror 6** JSON/code editor; replace 50 fake-world `/design-system` specimens/demos/fixtures + `schema-core` + `schema-to-field-render` with lean browsable `/design-system` swatch | `/design-system` swatch, `/ops` CodeMirror 6 editor, `teach*` (`Alt+/`), `revit.js`, and Fans/Ducts/Families tables pass browser drive (`−20K` to `−23K` net prod) | `ts/packages/kit/`, `ts/apps/web/src/design-system/`, `ts/packages/schema-core/`, `ts/apps/web/src/lib/schema-to-field-render/` |
| `w0-guards` | `pending` | Linux workbench | Move mechanical ratchet/shape `ts/tests/repo-guards` into oxlint rules; keep real safety guards (`~1.4K`) | `vp lint` enforces retired rules; remaining safety guards pass (`−6.5K` test) | `ts/tests/repo-guards/`, `ts/scripts/oxlint-*.js` |

### Wave 1 — SQLite Authority, Derived Cache, Immutable CAS & Smart Queue Eviction (Gated on `g0-s1-sqlite`)

| Slice | Wave-Status | Machine | Disjoint File Set | Falsifier | Observed Paths |
|---|---|---|---|---|---|
| `w1-pe-db` | `pending` | Linux workbench + Windows crash proof | `pe.db` Drizzle schema + migrations + Effect service: `host_fact`, `subject`/`work_edit`/`work_edit_path`, `command`/`op_attempt`/`command_claim`/`command_consumes`, `document_lineage`, `place`, `home_write`, `kv`; delete flat-file journal/work/move/log storage | 8 journal suites + Save As mid-move kill test + Settings/Pod `Work` undo + ADR 0050 crash loop green; zero `pending-work-moves.json` or JSONL journal files | `ts/apps/host/src/action-journal.ts`, `ts/apps/host/src/route-document-store.ts`, `ts/packages/runtime/src/route-workspace.ts`, `ts/packages/host-contracts/src/store.ts` |
| `w1-cache-cas` | `pending` | Linux workbench + Windows Revit proof | `cache.db` Drizzle schema (`model_line`, `model_version`, `element_span`, `spatial_row` + `rtree`, `reading`/`reading_element`, `doc_change`, `job`/`job_dep`/`dep_state`, `blob`, `fts5`); immutable SHA-256 CAS store; C# local spool writer replacing `SyncDigestStore` lock/chain; 4-predicate smart script-queue eviction; remove `pe.state` duplicate Pod Page reducer | Revit-closed digest diff & R-Tree 3D spatial query match native baseline; 4-predicate queue test proves unrelated edit reuses read, entering duct invalidates via old+new bounds, writes never coalesce; `SyncDigestStore` lock/chain deleted | `dotnet/Pe.Revit.Global/Services/Host/SyncDigestStore.cs`, `ts/packages/host-internal/src/observation-files.ts`, `ts/apps/host/src/pages/pe.js` |

### Wave 2 — Route-Kernel Collapse onto SQLite `Work` + Plain TanStack Router (Gated on Wave 1)

| Slice | Wave-Status | Machine | Disjoint File Set | Falsifier | Observed Paths |
|---|---|---|---|---|---|
| `w2-non-editing` | `pending` | Linux workbench | Move 9 non-editing routes (`chat`, `home`, `versions`, `ops`, `settings`, `design-system`, `machine-controls`, `page`, `duct-loss`) to plain TanStack file routes | All 9 routes pass browser navigation, deep links, and `teach*` without Route-Kernel admission | `ts/apps/web/src/routes/`, `ts/apps/web/src/shell/` |
| `w2-use-work` | `pending` | Linux workbench + Windows Revit proof | Implement `useWork()` + `useReading()` over `/feed?after=<seq>`; migrate `rooms` first to measure real glue, then `families`, `pods`, `duct-systems`, `fans`, `takeoffs`; delete `typed-mount.ts`, `places-navigation.tsx`, `work-feed-client.ts`, `shell-state.ts` cut vectors, and `agent-contracts/route-*` kernel OS | Human + Pea co-edit, stale `expectedRevision` refusal, shared undo, and closed-document Work retention pass across all 6 editing routes + Settings + Pods | `ts/apps/web/src/shell/typed-mount.ts`, `ts/apps/web/src/shell/places-navigation.tsx`, `ts/packages/agent-contracts/src/route-*.ts`, `ts/packages/web-kernel/` |

### Wave 3 — Single-Server `t3-pe` Plugin Host & Embedded Conversation (Gated on `g0-s2-t3-plugin`)

| Slice | Wave-Status | Machine | Disjoint File Set | Falsifier | Observed Paths |
|---|---|---|---|---|---|
| `w3-t3-server` | `pending` | Linux workbench + Windows MSI proof | Thin `t3code-pe` fork (~100 LOC diff) runtime-loading bundled `@pe/host-plugin` (`pe-plugin.mjs`) + serving `pe-web/`; delete `host/src/engine/*`, `host/src/chat-browser*.ts`, duplicate `machine`/`share`/`device-routes`/`telemetry`; keep Pe MSI, slim `Pe.Host.Tray`, bare `/find`, `@pe/browser` | Clean Windows Sandbox MSI install & upgrade passes; single Node server serves `/`, `/find`, `/_t3/`, `/pe/mcp`, `/pe/bridge`; Tailscale/pairing reaches Pe; Revit 2025/2026 `One Find` stays `< 30 ms` | `ts/apps/host/src/engine/`, `ts/apps/host/src/machine.ts`, `ts/apps/host/src/share.ts`, `dotnet/Pe.Host.Tray/` |
| `w3-t3-embed` | `pending` | Windows desk | Mount `/_t3/?embed=pea` inside Pe `R4Frame` (with `[Full T3 ↗]` + `McpAppFrame` inline cards + explicit session targeting only); delete `web/src/chat/*`, `web/src/workbench/*`, duplicate `web/src/machine/*` | End-to-end Revit turn from embedded T3 composer drives MEP Desk live over `/pe/events`, renders inline `McpAppFrame` card, enforces held commands, and preserves `Ctrl+K` / `Alt+/` / full-width 3D scene | `ts/apps/web/src/frame/r4.tsx`, `ts/apps/web/src/chat/`, `ts/apps/web/src/workbench/`, `ts/apps/web/src/machine/` |

## Deletion criteria

- Delete `docs/features/substrate/MAP.md` when `foundation-floor-20261208` closes (promoting any `Tried & rejected` findings to `host`, `design-system`, and `agent` ledgers).
- Crusade closes **only** when:
  1. Zero product capability regressions across `Fans`, `Ducts`, `Duct-Systems`, `Takeoffs/Space`, `Family Foundry`, `Pods`, `One Find` (`< 30 ms` warm open / `< 5 ms` queue), `revit.js`, `teach*`, `host-world`/TLA+, and `@pe/browser`.
  2. ADR 0050 crash-loop and live Revit held-command / undo / explicit-session-targeting falsifiers pass on `pe.db` (`synchronous=FULL`).
  3. All displaced flat-file stores, Route-Kernel replication layers, `@pe/kit` custom wrappers, fake-world specimens, dead generated files, parked DA projects, and `host/src/engine` + duplicate chat/machine stacks are deleted in the same milestone ("No Both Exist").
  4. Owner sign-off on: lean `/design-system` swatch + CodeMirror 6 editor + live Revit feel test of embedded T3 beside full-width MEP Desk.

## Risk tier per surface

- **High-Stakes Triad (non-author review before landing):**
  - `w1-pe-db` (Revit write custody, ADR 0050 open-outcome settlement, Save As atomicity, discard-epoch fence)
  - `w0-wire-clean` (public op contract emission & explicit session targeting enforcement)
  - `w3-t3-server` (installed MSI payload, single-server auth/Guest Share isolation, `Pe.Host.Tray` launch contract)
- **Routine (trailing tip review):**
  - `g0-*`, `w0-da-delete`, `w0-pe-app-clean`, `w0-kit-editor`, `w0-guards`, `w1-cache-cas`, `w2-non-editing`, `w2-use-work`, `w3-t3-embed`

## Decision log

- **2026-12-08 (owner):** Reframed post-One-Surface teardown around **zero product capability loss** and foundational simplification ([ADR 0067](../../adr/0067-sqlite-substrate-and-t3-plugin-host.md)): keep `Fans`, `Ducts`, `Duct-Systems`, `Takeoffs/Space/Partition/RHVAC`, `Family Foundry`, shared Human+Pea `Work`, `revit.js`, `teach*`, `host-world`/TLA+, `@pe/browser`, and `.agents/skills/` (`retro`, `modern-web-guidance`, `chrome-extensions`).
- **2026-12-08 (owner):** Locked **`drizzle-orm/node-sqlite`** (wrapped in one thin Effect service on Node 26 SQLite 3.54.1 with verified built-in **R-Tree** and **FTS5**) over raw `effect/sql` and local PGlite. De-emphasized Google Drive sync mechanics in favor of clean local SQLite + transport-agnostic immutable CAS fundamentals ready for future cloud sync.
- **2026-12-08 (owner):** Approved **Gate 0 spikes** (`g0-s1-sqlite` + `g0-s2-t3-plugin`) proving **both feasibility AND DX niceness** before Waves 1–3 cutover, alongside parallel **Wave 0 no-regrets cleanup** (retire parked DA stack with commit recorded in ledger; copy `CmdTapMaker`/`Benchmarks` to Firm Drive Pods; delete `AutoTag`/`CmdMep2040`/`SettingsRuntime` dup generator; delete dead `native-effect.generated.ts`; collapse `@pe/kit` + lean `/design-system` swatch + **CodeMirror 6** JSON/code editor; prune ratchet `repo-guards` → oxlint).
- **2026-12-08 (owner):** **Zero implicit session or composer selection-chip defaults** anywhere outside the in-Revit WebView; scrub any leftover selection-chip / implicit-default code during `w0-wire-clean` and exclude composer chip injection from the T3 embed bridge.
- **2026-12-08 (verified):** Six-seat multi-model Muse Counsels A & B (Fable 5.2, Neon, Astra, Muse Wonder Full 1.0) grounded against `20a78a22` and `.explore/t3code` (`6bec332fca`) converged on: two local SQLite WAL files (`pe.db` `FULL` + `cache.db` `NORMAL`), zero SQLite inside Revit, immutable SHA-256 CAS + 4-predicate smart script-queue eviction, and a ~100-line additive `t3-pe` runtime plugin fork preserving Pe's Edge PWA + MSI + `/find` + `@pe/browser`.
