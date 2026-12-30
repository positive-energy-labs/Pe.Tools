---
status: owner-approved-ready-for-cut-0
date: 2026-12-30
companion_adr: 0083-libraries-are-capabilities-runs-own-effects.md
target_home: docs/features/agent/MAP.md
delete_when: crusade closes
baseline_measured_at: 5dd36d2734 (main now 7295a24f41 / PeSdk 2.0.0-beta.8)
ceiling_net_prod_loc: -3500
target_net_prod_loc: -5000
---

# Raze Map: Libraries, Runs, Unified Look & Zero-Duplication Cutover

Outcome- and mechanic-oriented crusade plan for **ADR 0083**, hardened by 7 executed physics spikes and an 8-way high-effort critique (Astra, Fable, Opus, Neon). Read [0083-libraries-are-capabilities-runs-own-effects.md](./0083-libraries-are-capabilities-runs-own-effects.md) first for philosophy, the 7 Host nouns, and empirical proofs.

**Operating rule ("Write new → Delete old → Prove after"):** Each capability has **one** door at every landed cut on `main`. Swap the wire under all callers first so zero dual worlds survive, and track salvage ports on a separate line so bugfixes never obscure raze LOC accounting.

**Independent reads.** Root commissions each on the first working path, before migrating the remaining callers. Use one fresh reader across the capability and follow the actual code. Writers account for replaced behavior and tests before deletion.

- **Cuts 1–2.** Trace CLI, MCP, Page and Pod calls through Host, worker, SDK, Revit and the stored receipt. If Stop arrives after a write but before its reply, what can each caller honestly report and safely retry?
- **Cut 4.** Can one `StagedPlan` replace all four preview systems? Follow a dragged placement through preview, document change, disconnect and commit. Check what survives, what must refuse and where each old promise is proved.

When a finding grows into a separate design, name the promise that would fail if it waited. If none, save the evidence and decision for the owner after landing. Required proofs and introduced regressions stay in the cut.


---

## 1. Scope & Deliberate Non-Goals

- **In scope:** Urgent Dec 29 bugfix salvage (Cut 0), single `run({ source | member })` wire, compiler-derived index & DTO-inlined Symbol Cards, 15→5 TS product consolidation & `Pe.Revit.Global` dissolution, stability gating (incl. transitive `Manual J` hiding), warm C# + pooled OS-isolated TS runner with Host-pooled `pe-sdk serve` & `--permission`, `pe.js`/`pe.d.ts` Page door, `pea` CLI, compiler-derived PostHog/SQLite telemetry, unified `look` & 1-CAS `Evidence`, and collapsing all 4 preview systems + session recovery into one model with **no "on-demand" dual-world tail**.
- **Explicitly deferred:** Verification harness rewrite (keep `eval/pea/asks/` as our regression lock; rebuild `asks.ts` over `api.json` in Cut 1 so `gate --fast` stays green), new engineering-domain features (Fans/Rooms/Manual J/RHVAC/Sizing stay gated as `hidden`/`experimental`), and **Shape C ("The Mirror" idle-time element cache in `cache.db`)** — deferred immediately after Cut 4 with its `Target`/`Evidence`/`DocumentChanges` seam preserved.

---

## 2. What Is Replaced → With What → What Deleting It Means

### A. Pea MCP Tools (`10 → 4`) & `pea` CLI

| Surface | Current | Disposition | Replaced With | What Deleting It Means |
|---|---|---|---|---|
| **MCP** | `pe_find`, `revit_docs_search`, `revit_docs_fetch` | **Replace / Fold** | **`find`** | Unified progressive zoom: machine/docs + 1-line map, bucketed search (built-ins separate from Pods), DTO-inlined Symbol Cards, lazy `source: file:line` from slimmed **2.18 MB** `src.tar.gz` via Host, and Autodesk/Revit docs. |
| **MCP** | `pe_read`, `pe_do` | **Replace** | **`run`** | Runs TS or C# (`{ source }` writer-only; `{ member }` also reachable by UI/Pods/read-only remotes). Pages (`pe_do({ kind: "page" })`) move to `place.publishPage(...)` in `@pe/sdk`. |
| **MCP** | `capture_view`, `capture_page`, `read_image`, visual `read_document` | **Fold** | **`look`** | One visual door into unified `Evidence` (`model` Revit views; `pixels` Windows apps, Chromium/Pe Pages, image files, PDF/Bluebeam pages via `LiteParse` PDFium + annotations). Heavy non-visual PDF text/table extraction lives in `@pe/documents` inside `run`; browser downloads stay in `@pe/browser`. |
| **MCP** | `pe_feedback` | **Keep** | **`pe_feedback`** | Owner-approved tiny 4th tool (~30 tok) so defect reporting survives when `run` itself breaks. |
| **CLI** | `pea find`, `pea call`, `pea script execute`, `pea run`, `pea cancel`, `pea browser` | **Align** | `pea find`, `pea run` (routed through Host `/runs`), `pea look`, `pea cancel`, `pea browser` | Retires `pea call <op>` and `pea script execute`; routing `pea run` through Host closes ADR 0081's unreceipted CLI TS path. |

### B. The 216 Operations (Caller-Verified Disposition)

Measured caller breakdown across the repo: **73** called by UI/add-in/tray (`29` C#, `44` TS), **7** Pods-only (`7` C#), **95** Host/product-server only (`41` C#, `54` TS), **9** contract-only, **32** unreachable by anything except Pea's catalog.

| Family Group | Disposition | Replaced With | What Deleting It Means |
|---|---|---|---|
| **32 Pea-catalog-only ops** (`family.*`, `revit.catalog.*`, `revit.glance.*`, `revit.matrix.*`, `revit.detail.*`, `ducts.family-patch`/`ports`, `rooms.envelope`, `data-table/parameter-links.apply.plan`, etc.) | **Delete in Cut 2** | C# library methods + `find` / `run` | Immediate dead-wrapper removal as soon as Pea flips to `find`/`run`. |
| **77 C# ops with UI / Pod / product-server callers** | **Swap wire in Cut 1** | `run({ member: "cs:..." })` (mechanical wire swap, preserving behavior while `[Op]` + `ProductOpDispatcher` die) | Zero dual worlds, zero broken routes; One Find keeps one narrow native WebView port for `Navigate`/`Handoff`/focus. |
| **4 preview systems** (`*.preview`/`*.plan`, `write-intent`, `TransactRead` wrappers, `rehearsal.*` — ~22 keys + `build-dispatch.ts`) | **Delete in Cut 4** | Single-run `mode: "preview"` + generic **`Work.stagePlan` / `Work.commitPlan` (`StagedPlan`)** | Preserves `Placement`'s draggable `OST_PlaceHolderDucts` + `KeepProof` and reviewed `ducts.heal`/`families.apply` diffs with one mechanism instead of four. |
| **Session / SDK control** (`instances-actions.ts` 1,531L, `instances.ts` 353L, `bridge.*`, `document.temporary.*`) | **Slim & relocate in Cut 4** | Direct `revit()` (`@pe/revit`) + explicit recovery/lease helpers (`openCloud`, `resetSession`) | **Do NOT blindly delete `instances-actions.ts`** — it owns verified cloud copies, crash recovery, and leases called by 6 Desk controls; preserve those exact duties cleanly. |
| **Host core ops** (`work.*`, `action.*`, `settings.*`, `alternatives.*`, `decisions.*`, `findings.*`, `pointers.*`, `pod.*`, `project.*`, `host.*`, `logs.*`, `toolbar.*`, `document.sync.*`, `ops.read`) | **Collapse onto 7 Host Nouns** | Typed `@pe/sdk` library + `ProductDeclaration` HTTP routes + `/runs` inspector (replacing `/ops`) | Every Host fact has one typed table in `pe.db` (see §3). |

### C. Central Registries, Generators, Guards & Repo Layout

| Current Mechanism (LOC / Churn) | Disposition | Replaced With |
|---|---|---|
| `Op.cs` (485L), `ProductOpDispatcher.cs` (322L), `Pe.Dev.Catalog` + typegen chain (816L), `PeRoutes.generated.cs` | **Delete in Cut 1** | Single `run({ source \| member })` dispatcher + source-reading extractor (emits gitignored `api.json`, Symbol Cards, `IndexedCapabilityId`, and TS types). |
| `capability-tools.ts` (1,227L), catalog assembly (1,375L), `capability-act` (673L), `command-registry` (401L), `walls.ts` (408L; 70% `null`, 8.5% dead), `ratchet.json` (593L) | **Delete in Cut 2** | `find`/`run`/`pe_feedback`, required compile-time `next: NextMove` on `Refused`, per-ask inline `searchGap?` + `stable`-card coverage + 30-Pod crowd-out guard. |
| `pe-services.ts` (796L, 152 commits), `pe-routes.ts` (1,183L, 141 commits), `app.ts` (1,144L, 116 commits), `skills.ts` (486L), `route-manifest.ts` (991L) | **Decompose into Domains** | Extend existing `ProductDeclaration` / `product-assembly.ts` with Effect v4 `HttpRouter.use((r) => ...).pipe(Layer.provide(...))` + gitignored generated barrel + co-located `SKILL.md` + required admission door-kind on every route mount. |
| 15 TS product packages (`products/<name>/{contract,domain,host,web}`, 41 configs, 193 exports) | **Consolidate to 5 in Cut 1** | `@pe/ducts`, `@pe/rooms`, `@pe/families`, `@pe/loads`, `@pe/sizing` with 4 folders + folder-level `oxlint-boundaries.js` + fix `gate.ts:90` to type-check products directly. (New product floor: **~37 → 12 files**; single C#/TS capability: **6–7 → 3 files**.) |
| `Pe.Revit.Global` (8,866L) + 632 single-owner `Pe.Shared.RevitData` DTOs | **Dissolve in Cut 4** | `Pe.Revit.Mep`, `Pe.Revit.Ducts`, `Pe.Revit.Rooms`, `Pe.App`, owner-local DTOs; fix `Pe.App.Generation` so every `Pe.*` except `Pe.Shared.*`/`Pe.App*` hot-reloads; rename colliding `Verbs` classes. |
| Repo guards | **Exact split** | **Delete (657L):** `one-executable-command`, `native-via`, `pea-instruction-capabilities`, `capability-words`. **Keep & retarget:** `route-declaration`, `product-assembly`, `route-codegen-hash-scope`, `host-core`, `no-host-imports-web`, `file-dependencies`, `oxlint-boundaries`, `check-neutral-bundle`, `one-loss-engine`, `space-interval`. **Add:** AST docstring guard, monotonic stability guard, Roslyn tx-leak analyzer, `hidden` strip check, Pod-pollution check. |

---

## 3. Target `pe.db` & `cache.db` Schema Map (7 Host Nouns)

Fixes `pe.db`'s 40 `kv` namespaces, `host_fact` 50k pruning risking `lastDocumentKey` eviction, 5 fragmented blob stores, and `pod-jobs.ts` crash-recovery bugs:

| Noun | Typed Tables (`pe.db`) | Replaces / Deletes |
|---|---|---|
| **Target** | `document_lineage` (incl. Save As watermarks) | Identity lookups against pruned `host_fact` log |
| **Run** | `run` (was `command`), `run_step` (was `op_attempt`, pre-recorded `${runId}:${seq}` before dispatch) | Duplicate receipt copies in `host_fact`; `pod-jobs` in-memory lock & unrecovered `lastStatus: "running"` |
| **Work** | `subject`, `work_edit`, `home_write`, typed `history_*`, `alternative*`, `staged_plan` | Duplicate `history_doc_point`; `work` rows in `host_fact`; `build-dispatch` / `rehearsal_run` `kv` sprawl |
| **Evidence** | **One** CAS + `evidence` table (`kind: "model" \| "pixels"`, `access: "shared" \| "owner-local"`) | 5 separate blob mechanisms (`capture-receipts`, 8 `space_*` namespaces, sync digests, PNG folder) |
| **Place** | `place` (saved tabs/panes, published Pages), `pointer`, `notice` | `shell/places` + `thread-pointers` `kv` namespaces |
| **Activity** | `activity` (Tray spans, `observed`, doc lifecycle, sync occurrences — per-source caps) | `private_activity`, `private_observed`, `sync_occ*` `kv` sprawl; job-run `observed` rows |
| **Machine** | `machine` (install identity, Pod enable flags, automation schedules/triggers, webhook secrets, update pause, homes config) | Plaintext webhook tokens in `kv`; 6 scattered `kv` namespaces + 3 marker files |
| **`cache.db`** | `reading`, `blob`, `decision` (+ future Shape C Mirror element tables!) | `reading` rows polluting `pe.db` `host_fact`; `reading_element`; `cache.db` `kv` |

---

## 4. Non-Negotiable Physics & Observability Invariants

1. **SDK v2 Final Names (`PeSdk 2.0.0-beta.8+`):** Use `pe-sdk`, `@positive-energy/sdk-client`, `PE_SDK_*` everywhere. Switch every proof machine once in Cut 0 before branching.
2. **DTO-Inlined Cards & Role-Split `RevitAgentClient`:** Monotonic stability forces all parameter/return DTOs onto Symbol Cards (lifting `gpt-6.2-sol`, `haiku`, and `carbon` from 25% → 100%). Hide 20 dev/internal SDK methods and emit 6 single-line compact role cards (`revit.sessions`, `revit.docs.open`, `revit.docs.save`, `revit.seat`, `revit.cloud`, `revit.ops`) of **703–1,150 tok** each with depth-2 pruning on response-only diagnostic structs.
3. **3-Context Hot-Reload-Safe C# Cache & Outer `TransactionGroup` Rule (Proven in W2-1 on R26 & R24 `net48`):** Keep warm C# cache statics strictly inside `Pe.Revit.Scripting` (cleared in `UnloadAll()`), keyed on all 3 contexts (`Default` + `Pe.Tools` isolated ALC + generation ALC) + non-framework DLL mtime/length. **Open** outer `TransactionGroup` on `doc` for `read`, `preview` (`doc.Regenerate()` inside inner tx before `tx.Commit()`, then `ExportImage` before `RollBack`), and default `commit` (incl. Family Foundry `EditFamily`→`LoadFamily`). **Skip** outer TG ONLY when `allowIrreversible == true` in `commit` (Revit forbids `Save`/`SaveAs`/`Sync`/`Close` inside an open TG) or `doc == null`/read-only `read`. **Always** attach the 4 application-level pre-event guards when `allowIrreversible == false` (protects secondary open docs too). **Workshared `ExportImage` / preview trap (add `// FOOTGUN:` in Cut 2/3):** `ExportImage` and rolled-back previews borrow views/elements that rollback cannot release and can flip `VersionGuid`/modified flags with zero changed element IDs — refuse `mode: "preview"` on attached-to-central workshared models (require `openAs: "detached-discard-worksets"`) and never use `VersionGuid` alone to prove rollback on workshared models.
4. **Tamper-Proof Experimental Tiering & Shared `SemanticModel`:** Run `TransactionDisposalAnalyzer` (1.57 ms) and `ScriptTelemetryExtractor` (1.30 ms) over **one** shared `SemanticModel` per compile (never bind twice). Read `[Experimental]` attributes directly during the walk so `#pragma warning disable PE_*` cannot hide beta/alpha usage.
5. **Pooled OS-Isolated TS Worker + Host-Main-Thread `pe-sdk serve`:** Host owns one pooled `pe-sdk serve`; warm TS runs in a **pooled OS child process** (blocks native `Buffer.alloc` from OOM-killing T3!) with Node **`--permission`** (`--allow-fs-read=<dir>/*`, no `child_process`/`Worker`). Deterministic `${runId}:${seq}` is committed to `pe.db` `run_step` *before* dispatch; Stop kills the TS process and sends `cancelOp` over the surviving `pe-sdk serve`. Pass `>1 MiB` Revit data via `{ artifactPath, sha256, bytes }`.
6. **Observability Wired Before Deleting Registries:** Update `receipt-export.ts:6`, `mcp-analytics.ts:37`, and `field.ts:181` in Cut 2 to project directly from `Run` (`referencedSymbols`, `invokedCalls`, `rawRevit` fallback radar, `effectiveTier`, failure class), independent of whether PostHog is enabled, deduping `field.json` by `(install_id, root_run_id, family)`.
7. **Honest Capture & Access Control:** `seat.windows` filters by `Visible && Area > 0 && !DWMWA_CLOAKED && !WS_EX_TOOLWINDOW && Owner == 0 && Title != ""`; window capture keeps `CenterUniqueRgb >= 8`; non-Pe desktop captures are `owner-local`.
8. **Transitive Stability Gating:** Hiding `Manual J` gates transitive readings (`Rooms loads.ts:160`, `Sizing units.ts:142`), settings (`Loads product.ts:16`), SDK types, and runtime dispatch — never just a nav link.

---

## 5. Priced LOC Floor & Zero-Duplication Cutover Order

Baseline: `299,504` tracked production lines (`93,766` `dotnet/` + `205,738` `ts/`). Relocations count as `0`; tests never offset production; salvage ports tracked separately.

| Cut | Write New | Delete in Same Cut | In-Scope Prod LOC | Net Prod Delta | Gate / Proof |
|---|---|---|---:|---:|---|
| **Cut 0: Pre-Flight & Salvage** | **READY IN WORKTREES:** `PeSdk 2.0.0-beta.8` landed on `main` (`7295a24f41`), Gate-0 Spike W2-1 (`f8857271`) **PROVED GREEN** on R26 + R24 `net48`, **Cut 0A** (`220fc9d9`, C# salvage) & **Cut 0B** (`ecc0f759`, TS salvage) **BOTH GREEN & DISJOINT**. Remaining action on owner OK: merge Cut 0A + Cut 0B + promote ADR 0083 & MAP onto `main`, verify `verify:land`, clean spike worktrees (Spike 3 archived at `3f64d362` + `spike3-ref/`). | Ported Dec 29 branches | *(separate salvage line)* | *(separate)* | Cut 0A (`657/657` CS, R25/R24 green), Cut 0B (`158/158` TS, `262/262` guards), W2-1 (`2/2` R26+R24 live), then `verify:land` on merged Cut 0 |
| **Cut 1: One Wire + Compiler Substrate + 15→5 TS Consolidation** | `run({ source \| member })` dispatcher (incl. One Find narrow native UI port for `Navigate`/`Handoff`/focus), source-reading extractor (`api.json`, cards, `IndexedCapabilityId`, TS types), AST docstring guards, `asks.ts` over `api.json`, `[Experimental]` `net48`/`net8.0`, 15→5 TS product packages + `gate.ts:90` fix, `ProductDeclaration` Effect `HttpRouter.use` barrel. | `Op.cs`, `ProductOpDispatcher`, `Pe.Dev.Catalog`, old typegen, `PeRoutes.generated.cs`, 110 C# `[Op]` wrappers (swapped mechanically to `run({ member })`) | `3,373` | **−1,468 to −918** *(stop & redraw if worse than −900)* | Existing UI, Pod, product tests + `verify:land` + live Revit `read`/`preview`/`commit` + hot-reload proof |
| **Cut 2: One Tool Set + Warm Run + Direct `revit()` + Telemetry + `pe.js` + CLI** | `find`/`run`/`pe_feedback`, warm C# (3-context cache, tx-leak analyzer, pre-event guard), warm pooled OS TS runner (`--permission`, Host-pooled `pe-sdk serve`, pre-dispatch `${runId}:${n}` + `cancelOp`, 10 MiB artifact handoff), `@pe/revit` + `@pe/sdk` + shipped `pe.d.ts` Page SDK, slimmed 2.18 MB `src.tar.gz` via Host, Roslyn/TS telemetry projection (`receipt-export`, `mcp-analytics`, `field.ts`, `/runs`), `pea` CLI alignment + Pod bootstrap templates (`ScriptFileTemplates.cs`). | `pe_find`, `pe_read`, `pe_do`, `revit_docs_*`, `capability-tools.ts`, catalog assembly, `capability-act`, `command-registry`, `walls.ts`, `ratchet.json`, `/ops`, **32 uncalled ops**, 4 dead repo-guards (657L) | `9,338` | **−3,339 to −1,989** | Coworker asks (`<200 ms` + 30-Pod crowd-out), Hydronic plain-HTML + TS Page proof, real HTTP telemetry leak/dedupe proof, live Revit TS→C#→SQLite proof, `gpt-6.2-sol` ask check |
| **Cut 3: Unified `look` & 1-CAS `Evidence`** | Generalized `Evidence` table + single CAS (`owner-local` for arbitrary windows), `LiteParse` PDFium PNG + Bluebeam annotations, SDK `seat.windows` (`DWMWA_CLOAKED`) + `CenterUniqueRgb >= 8`. | `capture_view`, `capture_page`, `read_image`, visual `read_document`, `revit-window-capture.ts`, 4 redundant blob stores | `945` | **−371 to −71** | Live Chromium → CAS, PDFium Bluebeam render, live Revit view export, Windows `seat.windows` (plus `kp-pc` WGC when online) |
| **Cut 4: One Preview / `StagedPlan` + Session Cleanup + Stability Gating + `Global` Dissolution (By Family)** | Generic `Work.stagePlan`/`commitPlan` (preserving `Placement` draggable placeholders + `KeepProof`), typed `VerbRoute`, transitive `Manual J` hiding, `Rooms` (`beta`) + `Space` (`stable`) + `Ducts` (`stable`/`beta`) vertical proofs, slimmed `instances-actions.ts` preserving Desk recovery/leases, `Pe.Revit.Global` dissolution + 632 single-owner DTO moves, 7-noun `pe.db` schema cleanup (`Activity`/`Machine`/`pod-jobs` boot recovery). | All 4 old preview systems (`*.preview`/`*.plan`, `write-intent`, `TransactRead` wrappers, `rehearsal.*`, `build-dispatch.ts`), `Pe.Revit.Global`, `host_fact` pruning hazard — **zero "on-demand" remainder** | `3,005` | **−1,600 to −550** | Per-family UI + Pea journeys (Rooms, Ducts/Placement, Families/Schedules, disconnect recovery, One Find) on real Revit |
| **TOTAL** | | | **`16,661`** | **−6,778 to −3,528** (**Ceiling: −3,500**) | |

---

## 6. Definitive Dec 29 Salvage Table (Audited From Real Diffs)

Port these **9 verified fixes** in Cut 0 (do NOT merge whole branches except `revit-hands-fence`):

| Source | Ruling | Exact Scope & Why |
|---|---|---|
| `pea-knows/engineering` (`f3722de7`) | **PORT 5 urgent fixes** | **1) `PlacementIntent.cs:61` / `PlaceLib` / `DuctPlacer` / `Fluent` inventing `"12x8"` duct size & `9 ft` elevation (stamped-work risk — highest priority!);** 2) `DataTableEngine.cs:273` writing blank numbers as `"0"`; 3) default hydronic limits (1.5 m/s, 400 Pa/m); 4) `FamilySharedParameterSource.cs:80` spec mismatch + `ScheduleBindingResolver` blocker reasons; 5) `sync-rhvac.ps1` installed path fix. Drop branch. |
| `pea-knows/revit-hands-fence` (`ac7fa7b6`) | **KEEP whole (first)** | 2 files, clean merge; prevents false stale-fence refusals after multi-change write receipts. |
| `t3/changes-alternatives…` (`954dde8b`) | **KEEP commit only** | Fixes double-counted moved ducts (centerlines); drop untested WIP tip `33866fb1` and `what-changed.py`. |
| `t3/eng-fans-read-refuses…` (`b4986820`) | **KEEP 4 files + 4 tests** | `content-roots`, `content-store`, `door`, `fact-clock` — fixes false "refresh needed" 409 refusals. |
| `t3/eng-duct-size…` (`4e926b24` only) | **KEEP commit only** | Names unloaded links in clearance results (4 files + portable test); drop WIP tip & Python drive. |
| `pea-knows/pods-ready` (`70f21d44`) | **KEEP engine** | `pod-jobs`, `switches`, `kept`, `pod-index`, `plugin.ts`, pod product, payload pin, tests & asks — fixes lost Monday jobs, webhook collisions & `pea.run` runtime pin. Drop drives, generated axes & walls edits. |
| `pea-knows/outside-revit-land2` (`ada7d2fb`) | **KEEP 2 library files + asks** | `AutodeskCloud.cs` (318L) + `AutodeskContracts.cs` (125L) straight as library code; drop `AutodeskOps.cs` & drive. |
| `pea-knows/broken` (`4a3cba3b`) | **PORT 4 fixes** | 1) C# script lane (helper types beside statements, real line numbers, kept-on-failure summary); 2) `revit-transport.ts` immediate refusal vs. 60 s poll; 3) `capability-act.ts` returning running receipt; 4) `pe-db.ts` self-healing discard fence. *(Park `machine-checks.ts` 380L as separate feature.)* |
| `t3/rung-5-harness…` (`bf0b4ed6`) | **KEEP baseline JSON only** | Keep `eval/pea/runs/2026-12-29-6d9f6973f1.json` as before-raze anchor; drop deleted-harness code. |
| **DROP:** `a78bf1f8` (12-line recipe → schedule skill only), SDK `close-prompt-wip` (`da4ba7ef` — already superseded by SDK `6dea9cd6`), `picker-search-held`, `revit-hands-beta3-rehearsal`, `proof/*`. *(Uninspected branches `building-day`, `proof`, `pods-shared-train`, `h2` left untouched until audited.)* |

---

## 7. Locked Owner Rulings (All Settled 2026-12-30)

1. **ADR 0077 & ADR 0082 amendments:** **Approved (`1A-full`, `1B-local`).** C# scripts run under `mode: read | preview | commit` (outer `TransactionGroup` skipped iff `allowIrreversible == true`), Roslyn tx-leak analyzer, and 4 pre-event guards; central `walls.ts` deleted in favor of compile-time `next: NextMove` typed against `IndexedCapabilityId`.
2. **Revit 2023/2024 (`net48`) scope:** **Keep covered & proved on Revit 2024** (`W2-1` and `W2-3` already proven green on `net48` / R24).
3. **Stability tiers:** **3 mechanical tiers (`hidden | experimental | stable`)** with `PE_ALPHA_*` / `PE_BETA_*` diagnostic IDs carrying UI badge flavor; `Manual J` hidden transitively.
4. **Top-level Pea tools:** **4 tools (`find`, `run`, `look`, `pe_feedback`)**.
5. **Crusade Ceiling & Launch:** **Ceiling `−3,500` net prod LOC** (target `−5,000`; stop/redraw if Cut 1 > `−900`). Cut 0 salvage (`Cut 0A` `220fc9d9`, `Cut 0B` `ecc0f759`) and Gate-0 Spike W2-1 (`f8857271`) are ready; **held pending owner's greenlight after skill updates** before merging Cut 0 to `main` and seeding the fresh Cut 1–4 crusade root.
