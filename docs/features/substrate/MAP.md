# One Surface, One Floor Map

> Live effort map for Crusade `one-surface-20261208` (Wave 2 + spike-gated T3 side track; Waves 0–1 from `arch-floor-20261206` are closed and merged).
> **Pe.Tools base SHA:** `4916576b5c53781826b55ffa1f14513a825af8bc` (`main`)
> **Pe.Revit.Sdk base SHA:** `d7560e7ce1d6aedfd3e98474403d15c8ce87be21` (`master`, `0.1.0-beta.241`)
> **Integration branch:** `crusade/one-surface-20261208`
> **Companion ADR:** [docs/adr/0066-architecture-floor-and-alchemy-cutover.md](../../adr/0066-architecture-floor-and-alchemy-cutover.md)
> **Updated manifesto:** `.artifacts/library-floor/ARCHITECTURE-MANIFESTO-DRAFT.md`

## Nouns and invariants

- **Compass & honest deletion (`Move != Delete`):** Only distinct authored production lines retired minus new code/glue count. Moves, tests, and generated files score zero. Core target: **~−12.8K to −13.8K** net production lines (plus **−3K to −4K** retired specimens); **~−20K to −25K** if S3 (`dockview`) and S4 (T3 fork) pass.
- **One Find:** One hotkey and one pre-warmed WebView2 search overlay replace all five WPF palettes (`Commands/Do`, `Families`, `FamilyElements`, `Views`, `MruViews`) and the six-entry switcher ([PaletteRegistry.cs:17](../../../dotnet/Pe.App/Commands/Palette/PaletteRegistry.cs#L17)). Recent views are the empty state; filter pills slice views, families, elements, and commands; "Place matching families" becomes a One Find family verb.
- **Revit version boundary:** Embedded WebView2 surfaces target **Revit 2025 & 2026 (`net8.0-windows`) only** using Revit's shipped WebView2. **Revit 2023 & 2024 (`net48`) are browser-only** (Pea connects and runs scripts over the SDK bridge; zero bundled WebView2 runtime).
- **One Revit UI stack (`Pe.Revit.Ui` → 0 LOC):** `Pe.Revit.WebView` is built inside `Pe.Tools` first (with `.csproj` enforcement forbidding product-project references so focus/DPI/resize iteration stays in live Revit hot reload; SDK promotion is optional at close). All 4 non-palette WPF ribbon windows (`CmdScheduleManager`, `CmdScheduleManagerSerialize`, `CmdFFManager`, `CmdFFMigrator`) move onto `/pods` (`Run` + `Capture`) and `CmdProductLaunch`.
- **Locked UI primitive floor (`kit/lang`):** `ts/packages/kit/package.json` closes from ~76 open subpath exports down to **~20 core primitives** enforced by a one-in-one-out CI guard. **Help/teaching overlay (`teach*`) is explicitly KEPT** as our tutorial/instructional avenue. Feature-private components (`cell`, `minimap`, `code`) move to their single owning feature (0 deletion credit).
- **Dropped / Deferred (out of scope):**
  - 3D scene library swap (`picking.ts` 135L + `orbit-controls.ts` 19L — dropped).
  - `agent-browser` swap (verified `v0.45.0` has no raw `Domain.method` or typed TS CDP — dropped; `@pe/browser` untouched).
  - Schema wave (except the 1 C# op flag marking UI-only verbs local), Alchemy/SQLite durable store (deferred to isolated crash spike), and session-ID rename (persisted in journal recovery at `action-journal.ts:300-311`).

### 5-Line Seam Contracts

#### Contract 1 · Local Fast-Verb Door & Pre-Warmed Overlay (`A2`, `WA-1`, `WA-2`)
1. **Source of Truth:** The C# op catalog (`OpRegistry`) owns which verbs are UI-only local (`PostCommand`, open view, select); the Host owns the pushed row snapshot for the active document/session; `RevitDataRequestService.cs:299-308` (`ResolvePostableCommand` + `Post`) is the single native command executor.
2. **Identity Key:** Snapshot row key (`pe.find` key) bound to `(origin, connectionGeneration, navigationId)` verified by the existing check at `ToolbarWebViews.cs:226`.
3. **Effect Stamper & Durability:** Local UI-only verbs execute immediately on Revit's command queue, write the native receipt, and report evidence to Host asynchronously *after* dispatch (journal off the click path). Held commands refuse natively for every actor (`Ribbon.cs:91-94`); model writes and scripts stay on the journaled Host `/op/run` path (ADR 0050).
4. **Wire/Package Boundary:** One local `postMessage` door and remote `/op/run` both invoke the same native executor; no authorization policy lives in JS or `Pe.Revit.WebView`. Local door always acts under the Page principal, never spoofing the person.
5. **Deleted Owner:** Per-call uncached `HttpClient` `/host/status` probe (`HostEndpoint.cs:57-62`), per-post full AdWindows ribbon walk (`Ribbon.cs:96`), fresh `EphemeralWindow` per palette open, and 750 ms palette polling (`CmdPltCommands.cs:101`).

#### Contract 2 · `Pe.Revit.WebView` & Complete WPF Retirement (`A1`, `WB-1`, `WC-1`)
1. **Source of Truth:** `Pe.Revit.WebView` owns shared `CoreWebView2Environment`, hidden pre-warmed overlay window lifecycle, Win32/MFC `AfxFrameOrView*` focus handoff, DPI/resize, and theme sync. `Pe.Revit.Sdk`'s `RevitTaskQueue` (`RevitTaskQueue.cs:114`) owns Revit API thread marshaling.
2. **Identity Key:** One pre-warmed hidden WebView overlay per Revit process; ribbon button commands address web routes via `CmdProductLaunch.cs:9`.
3. **Effect Stamper & Durability:** `Esc` and post-action blur deterministically return Win32 focus to `AfxFrameOrView*` so the next Revit shortcut (`VV`, `VG`) lands in the drawing canvas; shutdown disposes WebView cleanly without crashing Revit.
4. **Wire/Package Boundary:** `Pe.Revit.WebView.csproj` forbids references to product projects (`Pe.App`, `Pe.Revit.FamilyFoundry`, etc.). `/pods` gains `Run` and `Capture` verbs backed by existing `ScheduleBridgeOps` (`:28-51`) and `FamilyFoundryBridgeOps` (`:33-62`).
5. **Deleted Owner:** `dotnet/Pe.Revit.Ui/` (6,989 authored LOC), `dotnet/Pe.App/Commands/Palette/` (4,454 LOC; ~1.3K pure Revit query/action helpers retained in `Pe.Revit.Global`/ops), Schedule + Family Foundry WPF windows (1,551 LOC), 9 `PaletteThreading` call sites, dead `Pe.Revit.FamilyFoundry.csproj:25` ref, and WPF package dependencies.

#### Contract 3 · `kit/lang` Primitive Floor (`B1`, `WC-2`, `WC-3`)
1. **Source of Truth:** `ts/packages/kit/package.json` explicit `exports` allowlist (~20 core primitives + owned `teach*` boundary) is the sole public UI primitive catalog; `/design-system` swatch route is its executable visual authority.
2. **Identity Key:** Package subpath export name (`@pe/kit/lang/<primitive>`).
3. **Effect Stamper & Durability:** A repo guard enforces the closed allowlist (one-in-one-out: adding an export fails CI unless an existing export is removed or an explicit ruling updates the floor).
4. **Wire/Package Boundary:** Standard interactive primitives use `@base-ui/react` and `cmdk` (and `dockview` for pane docking only if S3 passes); scrolling uses native scrollbars; `teach*` stays intact and accessible; feature-private widgets (`cell`, `minimap`, `code`) live inside their owning app/product folder.
5. **Deleted Owner:** 5 dead kit files (`index-tabs`, `activity`, `surface`, `theme-toggle`, `pane-strip`), facet-pill search bar + duplicate pickers (~2,196 LOC), projection scrollbar marks (~610 LOC), obsolete design-system specimens (~3K–4K LOC), and bespoke pane docking (~2.4K–3.2K LOC, gated on S3).

#### Contract 4 · Single Autodesk Sign-In Owner (`E1`)
1. **Source of Truth:** `Pe.Aps` (.NET token store + OS mutex) is the sole Autodesk OAuth token reader/writer, runnable when Revit is closed (via `Pe.Host.Tray` or narrow .NET CLI verb).
2. **Identity Key:** Canonical APS account/token record under the OS user state root.
3. **Effect Stamper & Durability:** Atomic token write under single `.NET` mutex; expired tokens refresh without concurrent TS/C# file races or PowerShell DPAPI subprocesses.
4. **Wire/Package Boundary:** Host calls the narrow `.NET` auth command with structured JSON stdout/exit codes (no inline shell JSON quoting).
5. **Deleted Owner:** Duplicate OAuth writer/mutex and PowerShell DPAPI helper in `ts/apps/host/src/aps-auth.ts` (727 LOC; 2 production callers).

#### Contract 5 · Side Track: Thin Headless T3 Fork (`S4` → `ST-T3`, never blocks close)
1. **Source of Truth:** Upstream T3 contracts (`@t3tools/contracts`) built/packed for Effect `4.2.0` + Pe's thin receipt/policy seam (`RunRef <-> OpAttempt`, payer policy, MCP wiring).
2. **Identity Key:** T3 `ThreadId`/`RunRef` joined to Pe `OpAttempt` ID.
3. **Effect Stamper & Durability:** T3 runs out-of-process (isolating `node-pty` / native addons from `Pe.Host.exe` SEA); only Pe writes Revit receipts.
4. **Wire/Package Boundary:** Additive T3 fork diff stays minimal (built `@t3tools/contracts` exports + single `extraMcpServers`/env hook across adapters).
5. **Deleted Owner:** Hand-copied wire/settings translation in `ts/apps/host/src/engine/` (~2K–5K honest net LOC retired if S4 passes).

## Ordered deletable slices

Wave: 0 g0-probe g0-s1-wv2 g0-s3-dockview g0-s4-t3 a1-webview-lib a2-fast-caches b1-kit-lock e1-aps-auth
Wave-Status: 0 ACTIVE
Estimate: g0-probe 1h 50L +
Estimate: g0-s1-wv2 2h 150L +
Estimate: g0-s3-dockview 2h 120L +
Estimate: g0-s4-t3 2h 80L +
Estimate: a1-webview-lib 4h 200L +
Estimate: a2-fast-caches 2.5h 120L +
Estimate: b1-kit-lock 2.5h 470L -
Estimate: e1-aps-auth 3h 400L -

| Slice | Stage | Machine | Disjoint File Set | Falsifier (`ROWS.md`) | Observed Paths |
|---|---|---|---|---|---|
| `g0-probe` | 0.0 (Gate 0) | Windows desk | Disposable probe script under `.artifacts/runs/<run>/probe/` | `J-G0-PROBE`: one-instrument baseline of 10 `VG` clicks + 10 palette opens on controlled Revit 2026 (ms per hop + journal bytes) | `dotnet/Pe.App/`, `ts/apps/host/src/` |
| `g0-s1-wv2` | 0.0 (Gate 0) | Windows desk | Throwaway spike branch / `.artifacts/` | `J-G0-S1`: hidden pre-warmed WebView2 → show → keypress → `VG` → `Esc` returns canvas focus (`<30ms` warm show, `<5ms` queue admit); gates Wave A | `dotnet/Pe.App/Toolbar/` |
| `g0-s3-dockview` | 0.0 (Gate 0) | Linux workbench | Throwaway spike branch (`ts/apps/web/src/pods/`) | `J-G0-S3`: `dockview` renders `/pods` (4 panes) preserving draft state, focus ring, and keyboard nav; gates `wc-3-dockview` | `ts/apps/web/src/pods/`, `ts/packages/kit/` |
| `g0-s4-t3` | 0.0 (Gate 0) | Linux workbench | Throwaway spike branch (`.explore/t3code` + `ts/apps/host/src/engine/`) | `T-G0-S4`: packed `@t3tools/contracts` imports cleanly on Effect `4.2.0` + exact sizing of `mcpServers` (27 sites) & install ownership; gates `st-t3` | `ts/apps/host/src/engine/` |
| `a1-webview-lib` | 0.1 (Day 1) | Windows desk | New `dotnet/Pe.Revit.WebView/*`, `Pe.Tools.slnx`, 9 `PaletteThreading` call sites (`AppCore.cs:86`, `Toolbar/`, 4 host op files, `BridgeDocumentWireTests`), `Pe.Revit.FamilyFoundry.csproj:25` | `T-A1`: `dotnet build` (`net48` + `net8.0`) green, zero `PaletteThreading` refs, `Pe.Revit.WebView` has zero product project refs | `dotnet/Pe.Revit.WebView/`, `dotnet/Pe.App/` |
| `a2-fast-caches` | 0.1 (Day 1) | Windows desk | `dotnet/Pe.Shared.HostContracts/Transport/HostEndpoint.cs`, `dotnet/Pe.Revit.Global/Ui/Ribbon.cs`, `dotnet/Pe.App/Host/CapabilityCatalogClient.cs` | `T-A2`: cached host discovery (invalidates on error/restart) + indexed ribbon lookup pass deterministic tests; zero per-call `HttpClient` alloc or full ribbon walk | `dotnet/Pe.Shared.HostContracts/Transport/HostEndpoint.cs`, `dotnet/Pe.Revit.Global/Ui/Ribbon.cs` |
| `b1-kit-lock` | 0.1 (Day 1) | Linux workbench | `ts/packages/kit/package.json`, delete 5 dead files (`index-tabs`, `activity`, `surface`, `theme-toggle`, `pane-strip`) + their specimens, new export-allowlist repo guard in `ts/tests/repo-guards/` | `T-B1`: repo guard fails when an unlisted `@pe/kit/lang/*` export is added; `gate.ts --fast` green | `ts/packages/kit/`, `ts/tests/repo-guards/` |
| `e1-aps-auth` | 0.1 (Day 1) | Windows / Linux | `dotnet/Pe.Aps/*` (+ tray/CLI verb), delete `ts/apps/host/src/aps-auth.ts`, update its 2 production callers + tests | `T-E1` + `J-E1-APS`: standalone APS sign-in & token read work with Revit closed; zero `aps-auth.ts` or PowerShell DPAPI refs | `dotnet/Pe.Aps/`, `ts/apps/host/src/` |

Wave: 1 wa-1-fast-door wa-2-one-find wb-1-pods-verbs
Wave-Status: 1 PENDING
Estimate: wa-1-fast-door 6h 900L +
Estimate: wa-2-one-find 8h 1400L +
Estimate: wb-1-pods-verbs 4h 250L +

| Slice | Stage | Machine | Disjoint File Set | Falsifier (`ROWS.md`) | Observed Paths |
|---|---|---|---|---|---|
| `wa-1-fast-door` | 1.1 *(after `g0-s1-wv2`, `a1`, `a2`)* | Windows desk | C# op local-flag attribute, `dotnet/Pe.Revit.WebView/*` overlay host, `dotnet/Pe.App/Toolbar/*`, `dotnet/Pe.Revit.Global/Services/Host/RevitDataRequestService.cs` | `J-WA-FAST`: live Revit 2026 warm show `<30ms`, key → queue admit `<5ms`, `Esc` returns canvas focus, held commands refuse, async receipt arrives in Host | `dotnet/Pe.Revit.WebView/`, `dotnet/Pe.App/`, `dotnet/Pe.Revit.Global/Services/Host/` |
| `wa-2-one-find` | 1.1 *(after `g0-s1-wv2`, `b1`)* | Linux workbench | `ts/apps/web/src/find/*` (One Find surface on `cmdk`), host snapshot push route, `ButtonRegistry.cs` single hotkey binding | `J-WA-FIND`: one hotkey opens One Find; empty state shows recent views; commands (`VG`), views, families (incl. "Place matching families"), and elements work end-to-end | `ts/apps/web/src/find/`, `ts/apps/host/src/` |
| `wb-1-pods-verbs` | 1.1 *(parallel)* | Linux workbench + Windows verify | `ts/apps/web/src/pods/route.ts` (+ `Run` & `Capture` UI over `ScheduleBridgeOps` / `FamilyFoundryBridgeOps`), `dotnet/Pe.App/ButtonRegistry.cs:60-87` repointed to `CmdProductLaunch.cs:9` | `J-WB-PODS`: `/pods` runs Schedule create/capture and Family Foundry plan/apply; 4 ribbon buttons open web routes cleanly | `ts/apps/web/src/pods/`, `dotnet/Pe.App/ButtonRegistry.cs` |

Wave: 2 wc-1-delete-wpf wc-2-kit-cuts wc-3-dockview
Wave-Status: 2 PENDING
Estimate: wc-1-delete-wpf 5h 11350L -
Estimate: wc-2-kit-cuts 6h 5800L -
Estimate: wc-3-dockview 6h 2500L -

| Slice | Stage | Machine | Disjoint File Set | Falsifier (`ROWS.md`) | Observed Paths |
|---|---|---|---|---|---|
| `wc-1-delete-wpf` | 2.1 *(after Wave 1)* | Windows desk | Delete `dotnet/Pe.Revit.Ui/*`, `dotnet/Pe.App/Commands/Palette/*` (keeping pure Revit helpers moved in `wa-1`/`wa-2`), `dotnet/Pe.App/Commands/Schedules/Ui/*`, `dotnet/Pe.App/Commands/FamilyFoundry/FamilyFoundryUi/*`, WPF NuGet refs; confirm Revit 2023/2024 `net48` bridge-only build | `T-WC-WPF` + `J-WC-LIVE`: `dotnet build` (`net48` + `net8.0`) green with zero `Pe.Revit.Ui`/WPF refs; Revit 2026 full One Find + `VG` + `Esc` + `/pods` + Revit 2024 bridge script smoke pass | `dotnet/Pe.App/`, `dotnet/Pe.Revit.Ui/` |
| `wc-2-kit-cuts` | 2.1 *(after `wa-2`)* | Linux workbench | Retire facet-pill search bar + duplicate pickers → `cmdk`, projection scrollbar marks → native scrollbars; relocate `cell`/`minimap`/`code` to owning routes; prune retired `/design-system` specimens; keep `teach*` intact | `T-WC-KIT` + `J-WC-SWATCH`: `pnpm verify` green; kit exports `<= ~20` + `teach*`; browser proof on `/design-system`, `/ducts`, `/fans`, `/pods`, `/pea` | `ts/packages/kit/`, `ts/apps/web/src/design-system/` |
| `wc-3-dockview` | 2.2 *(only if `g0-s3-dockview` passed)* | Linux workbench | Replace bespoke `PaneSplit` docking & move choreography with `dockview` across routes; delete bespoke docking files & specimens | `J-WC-DOCK`: `pnpm verify` + route-chaos browser journey pass with draft preservation across pane moves/folds | `ts/packages/kit/`, `ts/apps/web/src/shell/` |

Wave: 3 st-t3-fork
Wave-Status: 3 PENDING
Estimate: st-t3-fork 10h 3500L -

| Slice | Stage | Machine | Disjoint File Set | Falsifier (`ROWS.md`) | Observed Paths |
|---|---|---|---|---|---|
| `st-t3-fork` | Side track *(only if `g0-s4-t3` passed; never blocks Wave 2 close)* | Linux workbench | Thin T3 fork + `ts/apps/host/src/engine/*` deletion of hand-copied wire/settings glue | `T-ST-T3` + `J-ST-T3`: multi-harness run + `RunRef <-> OpAttempt` receipt join green with clean rebase against upstream T3 | `ts/apps/host/src/engine/` |

## Deletion criteria

- Delete `docs/features/substrate/MAP.md` after Wave 2 closes (promoting any `Tried & rejected` findings into the owning feature ledgers: `toolbar`, `design-system`, `pods`, `host`).
- Wave 2 closes **only** when all four hard falsifiers pass on live Revit 2026:
  1. Warm hotkey → first frame accepting keystrokes **< 30 ms**
  2. Keypress → Revit command queue admission **< 5 ms** (Revit's own dialog-open time reported separately)
  3. `Esc` returns keyboard focus to the Revit canvas every time (`VV`/`VG` lands in Revit)
  4. `dotnet/Pe.Revit.Ui/`, `Commands/Palette/` WPF UI, Schedule/FF WPF windows, `aps-auth.ts`, facet-pill search/duplicate pickers, and projection scrollbar marks are deleted in the same milestone (while `teach*` remains working and Revit 2023/2024 bridge scripting still compiles/connects).
- Owner final visual/feel sign-off is strictly two checks: **the `/design-system` swatch route + a 30-second live Revit feel test**.

## Risk tier per surface

- **High-Stakes Triad (non-author review before landing):**
  - `wa-1-fast-door` (local command dispatch vs held-command refusal & Page principal boundary)
  - `e1-aps-auth` (OAuth token custody & credential handling)
  - `wc-1-delete-wpf` (installed desktop payload, `net48` vs `net8.0` compilation, startup/shutdown WebView2 safety)
  - `st-t3-fork` (if active: `RunRef <-> OpAttempt` custody & payer/MCP boundary)
- **Routine (trailing tip review):**
  - `g0-*`, `a1-webview-lib`, `a2-fast-caches`, `b1-kit-lock`, `wa-2-one-find`, `wb-1-pods-verbs`, `wc-2-kit-cuts`, `wc-3-dockview`

## Decision log

- **2026-12-07 (owner):** Approved **"One Surface, One Floor"** mega-crusade bundling `Pe.Revit.WebView`, local fast-verb door, One Find (1 hotkey/surface replacing 5 palettes + 6-entry switcher; recent views empty state), complete WPF retirement (`Pe.Revit.Ui` → 0 LOC, `/pods` gains `Run` + `Capture`, 4 ribbon buttons become browser launches), `kit/lang` floor freeze (~20 exports + one-in-one-out CI guard + `cmdk` + native scrollbars + spike-gated `dockview`), and `Pe.Aps` OAuth (`aps-auth.ts` deleted).
- **2026-12-07 (owner):** **Revit 2023 & 2024 are browser-only** (confirmed with firm director: Pea connecting and running scripts over the bridge is all that's required; zero embedded WebView2 on 2023/2024; Spike S2 dropped).
- **2026-12-07 (owner):** **Keep the help/teaching overlay (`teach*`)** — needed as the tutorial/instructional avenue toward an intuitive externally sellable product.
- **2026-12-07 (verified & settled):** Dropped **3D scene swap** (`picking.ts` 135L + `orbit-controls.ts` 19L) and **`agent-browser` swap** (`v0.45.0` CLI-only Rust binary lacks raw `Domain.method` passthrough and typed TS CDP; keep `@pe/browser`, later slim toward `captivus/chrome-agent` typed CDP). T3 fork rides as a spike-gated side track (S4) that never blocks close; schema wave (beyond 1 op flag), Alchemy/SQLite durable store, and session-ID rename are deferred.
- **2026-12-07 (verified):** Five sealed counsel briefs grounding every file anchor, line count, and clash resolution live in `.artifacts/runs/` / conversation scratch (`counsel-neon-1`, `counsel-muse`, `counsel-astra`, `counsel-neon-2`, plus Fable 5.2 cross-examination).
