---
status: accepted
date: 2026-12-30
amends: [ADR 0061, ADR 0063, ADR 0072, ADR 0076, ADR 0077, ADR 0078, ADR 0079, ADR 0081, ADR 0082]
target_home: docs/adr/0083-libraries-are-capabilities-runs-own-effects.md
---

# 0083. Libraries are capabilities; Runs own effects

## Context

Pe.Tools grew around the **Operation** (`[Op]` / `op:family.noun.verb`) as its unit of capability, discovery, UI wiring, refusal routing, and telemetry. That architecture collapsed under its own machinery:
- **Merge magnets and authoring tax:** Adding one staged capability touched 7–13 files (a new product ~37 files). Hand-wired Host composition (`pe-services.ts`, `pe-routes.ts`, `app.ts`) took 116–152 commits in 30 days; central registries (`skills.ts`, `route-manifest.ts`, `walls.ts`, `ratchet.json`, generated catalogs) caused 11 of 31 merges in the 2026-12-29 run to conflict.
- **Pea already leans on scripts while the script lane was starved:** In 30 days (`eval/pea/field.json`), `scripting.execute` logged 1,440 calls (296 opaque failures, 20.6%) alongside 2,113 `bridge.sessions.list` plumbing calls and ~270 attributable domain ops — yet scripts had zero `Pe.Revit.*` default usings, 1,836 undocumented public C# types, no outer transaction envelope, and ~500–900 ms per-call reflection overhead.
- **Re-wrapping the SDK erodes fast:** Mirroring `PeSdk` (`@positive-energy/sdk-client` / `pe-sdk`) behind 1:1 Host ops duplicates contracts and delays new SDK capabilities.
- **No structural stability boundary:** Unfinished engineering features (e.g. Manual J wired transitively through Rooms, Sizing, and Loads) shared the same discoverable surface as stable core capabilities.

Seven physics proof spikes (2026-12-30, across real Revit 2026, Windows Session 1, Node 26.14, SQLite `pe.db`, headless Chromium, Roslyn `net48`/`net8.0`, `tsrs`, `vp pack`, and three weak models) proved that a cleanroom library-first core deletes ~3,500–6,800 net production lines while making scripting 16–48× faster and weak-model code authoring 100% reliable.

## Decision

**Delete the Operation as a unit of authoring.** An exported, documented C# or TypeScript library function is the capability. The folder and symbol replace flat op keys as the repo's organizer. The Host stops owning *what* Pea can do and owns only **facts that must survive or be shared across callers**.

```text
  Human Web UI · One Find · Pod Page (pe.js) · Pea (find / run / look / pe_feedback) · pea CLI
                                            │
                       ┌────────────────────┴────────────────────┐
                       ▼                                         ▼
            Host (7 Nouns, pe.db)                    Libraries (Capabilities)
            • Target   (lineage, open fence)         • C#  Pe.Space, Pe.Revit.*  (in Revit)
            • Run      (source|member, receipts)     • TS  @pe/ducts, @pe/browser,
            • Work     (cells, undo, StagedPlan)           @pe/revit (direct sdk-client), @pe/sdk
            • Evidence (1 CAS: captures, space)      • Skills (co-located SKILL.md)
            • Place    (tabs, pointers, Pages)                   │
            • Activity (caller-less Timeline log)                ▼
            • Machine  (identity, triggers, keys)    Compiler-derived api.json (gitignored)
                                                     + DTO-inlined Symbol Cards (zero registries)
```

### 1. Seven Host Nouns and What Is Not the Host's

> **The Host owns a fact only if another caller would be wrong when the process that computed it dies — or when an event happens with no caller at all.** Everything else is a library function.

**Naming rule:** Host execution is **`Run`**; a T3 agent turn is **`Turn`** (replacing `AgentRunRef`'s `run` collision). The script-side Host client is **`@pe/sdk`** (`@pe/host` stays `ts/apps/host`). Domain registration extends **`ProductDeclaration`** (`plugin` stays T3's `pe-plugin.mjs`).

| Host Noun | Sole Host Ownership (`pe.db`) | Portable (`host-core`) vs. Desktop (`apps/host`) |
|---|---|---|
| **Target** | Document lineage (`document_lineage`, Save As watermarks) and live fence cache (never resolved from pruned logs) | Schema & lineage in `host-core`; `pe-sdk` bridge in `apps/host` |
| **Run** | Execution lifecycle (`run`, `run_step`), `mode`, Stop, deterministic child IDs (`${runId}:${n}`), `uses: [ids]`, stability `effectiveTier`, `ActionReceipt` | State machine & receipts in `host-core`; workers & `pe-sdk` pool in `apps/host` |
| **Work** | Shared cell edits (`subject`, `work_edit`), per-author undo, History checkpoints, Alternatives, generic **`StagedPlan`** (`stagePlan`/`commitPlan`) | Fully in `host-core` + `host-internal` |
| **Evidence** | **One** CAS + `evidence` table unifying captures, Space chunks, sync digests, and History-pinned readings (`kind: "model" \| "pixels"`; non-Pe windows `owner-local`) | Metadata schema in `host-core`; CAS, PDFium, CDP, WGC in `apps/host` |
| **Place** | Open tabs/panes, thread pointers, notices seen, published scratch/Pod Pages | Fully in `host-core` / `apps/host` |
| **Activity** | Caller-less events: Tray foreground/idle spans, `observed` rows, document open/save/sync/close, sync occurrences (capped per source). **Timeline** is a derived view over `Run + Work + Activity + T3 Turn` | Schema & Timeline projector in `host-core`; Tray/observers in `apps/host` |
| **Machine** | Install identity, runner enrolment, Pod enable flags, Pod automation schedules/triggers (`everyMinutes`, sync, webhook), webhook secrets (never in undoable `Work`), update pause, homes config | Config schema in `host-core`; scheduler & secrets in `apps/host` |

**Explicitly NOT the Host's:** **T3** owns threads, `Turn`s, pairing, and MCP sessions. **`PeSdk` (`pe-sdk`)** owns Revit session roster, durable claims, seat leases, and updater receipts. **Homes** (disk folders) own settings files, write-once ADR 0079 decisions, Pod folders, and firm keys. **Revit** owns model data. Uncited transient readings live in rebuildable `cache.db`.

### 2. Canonical Identity, Compiler-Derived Index & Repo Structure

- **The folder and symbol replace flat keys:**
  - C# symbol: `cs:Pe.Space.SweepPath.Nearest` (namespace minus `Pe.`/`Pe.Revit.`, **no arity** — overloads share one ID).
  - TS symbol: `ts:@pe/ducts#solve` (**package root only** — internal file moves never break IDs).
  - Skill: `skill:ducts/heal` · Screen: `page:ducts/fans` · Pod script: `pod:activity/jobs/google-chat.ts`.
  - Stored Work cell names and ADR 0079 decision keys remain hand-declared strings that survive code refactors.
- **Opt-in visibility (`unmarked = hidden`):** Non-test `dotnet/Pe.*` exposes 1,836 public types (898 in `Pe.Shared.RevitData`). Only symbols with public API docstrings and a stability tag enter `api.json` and the SDK bundle.
- **AST-scoped public docstrings:** `oxlint-comments.js` and `CommentGuard.cs` allow `/** ... */` JSDoc immediately attached to exported TS declarations and `///` XML docs immediately attached to `public` C# declarations (carrying summary, coworker `<finds>`/`@finds`, `<example>`, and stability). Body and internal comments remain banned.
- **Gitignored build outputs, source-read extractor:** The extractor reads C# and TS source directly (not Release-only `.xml` files) plus globbed `SKILL.md` frontmatter to emit gitignored `api.json`, the 1-line-per-family prompt map, generated `IndexedCapabilityId` unions, and **DTO-inlined Symbol Cards** (1–1.5k tok/domain; `@positive-energy/sdk-client` split into 6 compact single-line role cards of 700–1,150 tok with depth-2 pruning on response-only diagnostic structs).
- **Lean repo boundaries:** Merge the 15 TS product packages into 5 domain packages (`@pe/ducts`, `@pe/rooms`, `@pe/families`, `@pe/loads`, `@pe/sizing`) with folder-level `oxlint-boundaries.js` enforcement. Dissolve `Pe.Revit.Global` and relocate single-owner `Pe.Shared.RevitData` DTOs beside their owners. Make `Pe.Shared.*` and `Pe.App*` resident and **every other `Pe.*` hot-reloadable**. Keep `eval/pea/asks/` central; replace committed `ratchet.json` with inline per-ask `searchGap?` + `stable`-card/skill coverage + a 30-Pod crowd-out guard.

### 3. Stability Is Reachability + Monotonicity

Three mechanical tiers (with `alpha`/`beta` flavor in the diagnostic ID for experimental UX badges):
- **`hidden` (default; e.g. Manual J):** Unmarked/internal. Absent from `api.json`, SDK `.d.ts`, transitive product readings/settings, and runtime dispatch.
- **`experimental` (`PE_ALPHA_<AREA>` / `PE_BETA_<AREA>`; e.g. Fans, Rooms, Sizing, Takeoffs, RHVAC, Families, Schedules, Duct Heal):** C# `[Experimental("PE_*")]` (6-line polyfill on `net48`, native on `net8.0`); TS opt-in subpath / `optIn`. Fails compile by default. Opted-in IDs compile with **`ReportDiagnostic.Info`** (never `Suppress`), and the telemetry walker also inspects `[Experimental]` attributes so `#pragma warning disable PE_*` cannot hide experimental use. Parent receipts stamp bottom-up `effectiveTier = min(actuallyUsedTiers)`.
- **`stable` (Host nouns, `@pe/revit`, `@pe/sdk`, `@pe/browser`, `Pe.Space`, `@pe/ducts` loss physics, `Pods`):** Default indexed; signature-checked against prior release for Pods.

**Monotonic contract rule (build-enforced):** Every parameter and return type of an indexed symbol must have stability `>=` the symbol's stability and be rendered inline on its Symbol Card (with required cross-namespace C# `using`s).

### 4. One Wire (`run`), Uniform Envelope, Direct `revit()` & Browser Parity

There is **no separate `[Callable]` RPC system** and **no 1:1 SDK op wrappers**. One `run` primitive accepts:
- **`{ source, language: "ts" | "cs" }`** — arbitrary code; **requires `writer()` in every mode** (even `mode: "read"`, because code can touch disk/network).
- **`{ member: "<canonicalId>", input }`** — invokes a single indexed library function by symbol ID with typed JSON args. Built-in web routes, `ProductDeclaration` host routes, Pod Pages (`pe.js` + shipped `pe.d.ts`), and **read-only remote non-owners** (restricted to pure-read members, preserving ADR 0077) all share this single wire. Embedded One Find keeps one narrow native WebView port strictly for Revit UI-only `Navigate`/`Handoff`/focus effects.

**Cross-runtime physics:**
- **Strict TS-orchestrates-C# (zero C#→TS callbacks):** Prevents deterministic Revit STA `ExternalEvent` deadlocks. Large (`>1 MiB`) C#→TS snapshots pass by `{ artifactPath, sha256, bytes }` handle (`~194 B` on wire; 10 MiB parsed in ~35–57 ms).
- **Warm C# `Run` (`~30–50 ms` across Revit 2024–2026):** Scope-plan + base Roslyn compilation cached in a collectible generation assembly (`Pe.Revit.Scripting`, keyed on all 3 contexts: `Default`, `Pe.Tools` isolated ALC, and generation ALC, plus non-framework DLL mtime/length; proven across live hot-reload `gen 1 → gen 2` with zero stale-type errors), curated `Pe.Revit.*` default usings, Roslyn undisposed-`Transaction` analyzer (`PE_TX_DISPOSAL`/`PE_TX_ESCAPE`), outer `TransactionGroup` (`read | preview | commit`, lifting `RehearsalRunner`'s 5 post-rollback checks into the envelope — **opened** on `doc` for `read`, `preview` [refused on attached-to-central workshared models because rollback does not release borrowed views/elements touched by `ExportImage` or temporary edits and can still flip `VersionGuid`/modified state even with zero changed element IDs — use `openAs: "detached-discard-worksets"` instead; `Document.ExportImage` renders temporary geometry cleanly when `doc.Regenerate()` runs inside the inner tx before commit], and default `commit` [incl. multi-doc Family Foundry `EditFamily` → `LoadFamily`]; **skipped** ONLY when `allowIrreversible == true` in `commit`, because Revit forbids `Save`/`SaveAs`/`SyncWithCentral`/`Close` inside an open `TransactionGroup`, or when `doc == null` / read-only `read`), and the 4 application-level Revit pre-event cancellation guards (`Save`, `SaveAs`, `SyncWithCentral`, `Close`, protecting secondary open docs too!) attached whenever `allowIrreversible == false` and failing the Run on silent cancellation.
- **Warm TS `Run` (`~8–20 ms`) + Host-pooled `pe-sdk serve`:** Warm TS executes inside a **pooled OS child process** (protecting T3 from native `Buffer.alloc` OOM!) launched with Node **`--permission`** (no `child_process`, no `Worker`, scoped `--allow-fs-read=<dir>/*`), talking to ONE Host-main-thread pooled `pe-sdk serve` over IPC behind the thin `revit()` proxy + `module.registerHooks`. Host pre-records deterministic `${runId}:${seq}` in `pe.db` `op_attempt` **before** dispatching any child RPC; on Stop/timeout, killing the TS runner immediately fires `cancelOp` over the surviving `pe-sdk serve` pool. TS `mode` acts as a parent ceiling; child `revit.runCsharp` defaults to `mode: "read"` and refuses a 2nd live-doc `preview` unless `{ independent: true }`.
- **Multi-turn staged workflows (`placement`, `ducts.heal`, `families.apply`):** Single-run `mode: "preview"` replaces ephemeral rehearsal; multi-turn human inspection (draggable `OST_PlaceHolderDucts` + `KeepProof`, reviewed diffs) uses **one generic `Work.stagePlan` / `Work.commitPlan` (`StagedPlan`)**, deleting all 4 bespoke preview systems (`*.preview`/`*.plan`, `write-intent`, `TransactRead` wrappers, `rehearsal.*`).

### 5. Four Pea Tools (`find`, `run`, `look`, `pe_feedback`), Installed Source & Refusals

- **`find`** — Progressive zoom: `find()` (live machine/Revit/docs + 1-line family map), `find({ query })` (bucketed search separating built-ins from Pods so Pods never crowd out core asks), `find({ card })` (DTO-inlined Symbol Card), `find({ source })` (lazy read from slimmed **2.18 MB** `src.tar.gz` served by Host so `api.json.commit === src-manifest.json.commit`), and `find({ revitDocs })`.
- **`run`** — Executes TS or C# (`{ source | member }`) under the uniform `Run` envelope. `pea run` routes through the Host `/runs` endpoint too, closing ADR 0081's CLI receipt gap.
- **`look`** — One visual door into unified `Evidence` (`kind: "model"` Revit view with `modelBounds`, or `kind: "pixels"` for any Windows app via `seat.windows` + `DWMWA_CLOAKED` + WGC/`PrintWindow` with `CenterUniqueRgb >= 8`, Chromium/Pe Page, image file, or PDF/Bluebeam page via `@llamaindex/liteparse` PDFium PNG + `/FreeText`/`/Square` annotation rects & vectors). Browser downloads stay a File/Artifact helper in `@pe/browser`.
- **`pe_feedback`** — Kept as a tiny 4th tool (~30 tok) so defect reporting survives when `run` itself is broken.
- **Typed local refusals (supersedes ADR 0082's central `walls.ts`):** `Refused` requires a compile-time `next: NextMove` (`{ kind: "use", target: IndexedCapabilityId } | "again" | "person" | "internal"`), deleting the 408-line merge magnet while making dead refusal targets a `tsrs` compile error.
- **Door-kind admission:** Every mounted route declares its admission tier (`public | read | writer | owner-local | service`); unknown routes default to `writer()`.

### 6. Observability Without Op Keys

Observability is a projection of execution evidence — zero per-verb telemetry boilerplate:
- **C# (`~1.3 ms` shared `SemanticModel`):** Extracts canonical `cs:Pe.*` `referencedSymbols` (verified by assembly identity, unwrapping reduced extensions, stripping generics/arity), **`revit-api:<Type.Member>` raw Revit API fallback radar** (automatically exposing missing Pe library verbs!), `[Experimental]` `effectiveTier`, and exact failure class. Zero source strings, identifiers, or model names leave the PC.
- **TS:** Records `invokedCalls` from the Host IPC/`revit()` proxy + static `@pe/*` imports + child `runId` joins.
- **Single projection:** Local `/runs` (replacing `/ops`), Timeline, bounded privacy-safe PostHog events (ADR 0073), and `eval/pea/field.json` (deduped by `(install_id, root_run_id, family)`) all project from the same `Run` receipt.

## Empirical Physics Anchors (Measured 2026-12-30)

| Spike | Real Surface | Measured Anchor |
|---|---|---|
| **Spikes 5A–5D** (Weak-model Code-Mode A/B) | `gpt-6.2-sol` (low), `claude-haiku-5-5` (low), `gemini-4-carbon` (low) compiled via `tsrs`/`node`/`dotnet` | **Raw cards:** Sol `1/4` (25%), Haiku `1/4` (25%). **DTO-inlined cards:** Sol **`4/4`**, Haiku **`4/4`**, Carbon **`4/4` (100%)** first-shot, incl. multi-step `revit()` seat-lease + dialog-press. |
| **Spike 1 & W2-1** (Warm C# + Revit Guard + Hot-Reload + R24) | Real Revit 2026 (`snowdon-26` + workshared) & Revit 2024 (`net48`) + `628` portable tests | Warm C# **`478–897 ms → 29–53 ms`** (R26) & **`438 → 42 ms`** (R24 `net48`); live hot-reload `gen 1 → gen 2` clean (0 stale types); +22 `Pe.Revit.*` usings = 0 collisions (`+0.5 ms`); `ExportImage` inside rolled-back `preview` captured temp geometry & passed 5/5 post-rollback checks; Family Foundry (`EditFamily`/`LoadFamily`) succeeded inside outer TG while `Save`/`SaveAs`/`Sync`/`Close` threw → exact rule: skip outer TG iff `allowIrreversible == true`; all 4 pre-events cancellable on R26 & R24; `[Experimental]` identical on `net48`/`net8.0`. |
| **Spike 2 & W2-2A** (Warm TS + Pooled Bridge + `--permission` + 10 MiB) | Real Revit 2026 + Node 26.14 + real `pe.db` | Warm worker `156.9 → 8.3–19 ms`; `MessagePort` → pooled `sdk-serve`: **`0.4–0.7 ms`**; `terminate` (`1.2–1.9 ms`) + `cancelOp` (`0.45–0.68 ms`) over surviving PID + pre-dispatch `${runId}:${n}` crash recovery; per-worker `--permission` native; `10.3 MiB` handoff `35–57 ms`; `Buffer.alloc` bypasses `maxOldGenerationSizeMb` → use pooled OS child process. |
| **Spike W2-3** (Roslyn `Info` + Telemetry + Tx Analyzer) | Real Roslyn 4.11 (`net48` + `net8.0` + `RevitAPI` 2024/2026) | `WithOptions(Info)+Emit`: **`3.03 ms`** (`net8.0`), **`1.34 ms`** (`net48`); `SemanticModel` extraction: **`1.30 ms`** (0 spoofing, 0 PII); Tx analyzer: **`1.57 ms`**, `20/20` negative rejected, `13/13` positive + `12/12` shipped Pods allowed. |
| **Spike 3** (Compiler Index + Guards + Effect v4) | Roslyn, `tsrs`, `oxlint`, `CommentGuard.cs`, `vp pack` | `1,836` public C# types → `unmarked = hidden` mandatory; AST docstring guard `14/14` pos + `14/14` neg; Effect v4 `HttpRouter.use` generated barrel packed in `12 ms` (`0` `any` casts). |
| **Spike 4** (`look` + PDFium + Windows) | Real Windows (`demo-pur10-11`) + Chromium + `LiteParse` v2.18 | PDFium renders PNG in `55 ms` + extracts Bluebeam `/FreeText`/`/Square` rects & vectors; `DWMWA_CLOAKED` cut `222 → 0` HWNDs; locked desktop proved `CenterUniqueRgb >= 8` load-bearing. |

## Consequences

- **Net deletion:** Priced theoretical floor of **−3,528 to −6,778 net production lines** (crusade ceiling **−3,500**, target **−5,000**), collapsing 216 ops, 10 MCP tools, 4 preview systems, 5 blob stores, and 2 C# dispatch doors into one wire and one Run model.
- **Explicit reversals of prior ADRs:** Reverses ADR 0077's voluntary-transaction/no-static-policy rule for scripts (now mandatory envelope + undisposed-`Transaction` analyzer + pre-event guard) and ADR 0082's central `walls.ts` table (now compile-time typed `NextMove` on `Refused`). Closes ADR 0081's unreceipted TS gap and ADR 0061's split log/journal debt.
- **Preserves future Shape C ("The Mirror"):** Keeping `Target` lineage/fences, `Evidence` revision stamps, and `PeSdk` `DocumentChanges` clean lets an idle-time Revit element stream into `cache.db` drop beneath `find`/`run` afterward with zero rework.
- **Remaining owed verification (non-blocking):** Unlocked-desktop WGC capture proof on `kp-pc` once online (`Spike.WindowCaptureProbe` ready). All 8 core Revit/Roslyn/Node/SQLite/Chromium/weak-model physics spikes are now proven.

## Considered options

- **Keep `[Callable]` as a second RPC layer beside `run`:** 77 C# methods need typed non-script callers (UI, Pods, product servers, read-only remotes); a separate `[Callable]` dispatcher recreates a second registry. Unified into `run({ source | member })`.
- **In-process `worker_threads` with `resourceLimits` only:** `W2-2A` proved `Buffer.alloc` external memory bypasses `maxOldGenerationSizeMb` at >2 GiB/s and could OOM-kill T3. Using a pooled OS child process (with `--permission` + IPC to Host-pooled `pe-sdk serve`) keeps ~10–20 ms warm latency with full OS OOM isolation.
- **Keep 5 Host nouns and stuff Activity/Machine into Work/Run:** Failed the ownership test (`Activity` has no caller; `Machine` secrets cannot live in undoable `Work`; `pod-jobs.ts` had unrecovered in-memory locks). Expanded honestly to 7 nouns + "Not the Host's".
- **Allow C# → TS reverse callbacks from Revit scripts:** Revit drains `RevitTaskQueue` on one STA UI thread; any callback touching Revit deadlocks deterministically. Rejected in favor of strict TS-orchestrates-C#.
- **Committed `ratchet.json` or offline diff-vs-base ask check:** `ratchet.json` conflicts on every parallel branch, and diff-vs-base fails offline because `api.json` is gitignored. Replaced by per-ask `searchGap?` + `stable`-card coverage + 30-Pod crowd-out test.

## Amended 2026-12-31, kaitpw

The wire stands. What changes is which libraries exist and how Pea is told about them.

**A domain library is built only where Pea cannot do the job easily on its own, or where a surface on top pays off.** Pea can already call the whole Revit API through `run`, and in the field it drew wiring diagrams, renumbered sheets and stripped models that way. Four questions decide, in order:

1. **Raw first.** Give the least capable model we use the job, the raw Revit API and three tries on a real model. If the result reads back true, there is no library.
2. **Would anyone notice a wrong answer?** An easy job can be silently wrong. Where it can, build the small check that catches it. A number an engineer stamps is never the model's arithmetic: tested code computes it and shows its inputs, their sources and its blanks.
3. **Does a surface pay off for the person?** Then build the surface and only the contract it needs. A schedule needs no library, and a good table is worth a great deal.
4. **How many hours does it save?** Hard is not enough when a person can do the job by hand in a minute.

A job left raw is still named when Pea is introduced, because people ask only for what they have heard of.

**Three words replace "indexed".** Reachable: a script can call it, because it is public. Advertised: `find` leads Pea to it. Promised: its signature will not change under a Pod.

- **Advertised is an entry type and everything its signatures mention**, as the compiler resolves them. An entry is the one thing a script starts from for a job. This replaces "a docstring and a stability tag" in section 2: a docstring is required only on the entry. A library is advertised only after it passes the four questions.
- **Promised is stable, with its whole closure checked** against the last release. This replaces the monotonic rule in section 3 for everything short of stable.
- **Public stays public.** Making a type `internal` takes it out of reach of Pea's scripts, so it is a wall and carries a wall's burden ([ADR 0082](0082-pea-knows-a-capability-when-a-coworkers-words-reach-it.md)). No type is hidden because its library is large.
- **Unmarked no longer means hidden.** Unfinished engineering that can produce a stamped number, such as Manual J, was hidden only by that rule. It now carries an explicit gate.
