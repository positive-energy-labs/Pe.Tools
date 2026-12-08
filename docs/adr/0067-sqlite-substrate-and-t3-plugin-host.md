# 0067: SQLite substrate, immutable CAS, and single-server T3 plugin host

Status: accepted (cutover gated by Gate 0 feasibility and DX spikes) · Date: 2026-12-08
Supersedes: layers 2–5 of [ADR 0066](0066-architecture-floor-and-alchemy-cutover.md), [ADR 0040](0040-t3-is-the-agent-engine-on-a-flagged-track.md) rule 5 ("no T3 patch"), and the Effect-Schema-only mandate of [ADR 0051](0051-csharp-generates-effect-schema.md). Preserves [ADR 0050](0050-workflow-owns-durable-commands.md), [ADR 0037](0037-three-content-homes-one-write-door.md), [ADR 0038](0038-consent-is-a-notice-three-guards-on-project-documents.md), [ADR 0052](0052-no-guard-on-sending-outward.md), [ADR 0060](0060-a-document-is-addressed-by-its-key.md), [ADR 0061](0061-each-fact-has-one-owner-the-timeline-is-a-view.md), and [ADR 0065](0065-reset-only-rejected-host-state.md).

## Context

After Waves 0–1 (`arch-floor-20261206`) and Wave 2 (`one-surface-20261208`, deleting `Pe.Revit.Ui` and WPF palettes/windows), `Pe.Tools` still holds 587.9K code LOC (412.2K hand-authored prod, 147.7K test, 28.1K generated). Two deep multi-model counsels grounded against `20a78a22` and `.explore/t3code` (`6bec332fca`) established four facts:

1. **Zero product capability should be dropped.** The ~135K LOC of MEP engineering engines (`ducts`, `fans`, `duct-systems`, `rooms`, `Pe.Revit.Space/Takeoff/Partition`, `FamilyFoundry`, 3D scene), `revit.js`, `teach*`, `host-world`/TLA+, `@pe/browser`, and shared Human+Pea `Work` are product value, not bloat.
2. **Five hand-rolled flat-file databases** (`store.ts`, `action-journal.ts`, `route-document-store.ts`, `observation-files.ts`, `SyncDigestStore.cs`) plus the Route-Kernel replication OS drive most accidental complexity, while blocking Git-like Revit document branching/sidings, shared 3D geometry digests, and smart script-queue eviction.
3. **ADR 0066's `@alchemy.run/domain` + `EffectUI` cutover** has zero code in the tree and risks rewriting existing meta-framework concepts into a new DSL before deleting them. Meanwhile, Node 26.14.0 ships built-in `node:sqlite` (SQLite 3.54.1) with **R-Tree** and **FTS5** compiled in, and `drizzle-orm/node-sqlite` gives compile-time typed tables/joins and a clean path to cloud Postgres later.
4. **T3 Code moves at ~200+ commits/day** (`ChatView.tsx` 916 touches / 10 days, `ws.ts` 367, `Migrations.ts` 27 migrations / 10 days) and pins patched `effect@4.1.5` vs. Pe's `4.2.0`. Importing T3 chat components pulls 1,041 of ~1,510 files, and merging workspaces causes immediate rebase lockstep. Conversely, a tiny (~100 LOC) additive T3 server/embed fork loading a pre-bundled `@pe/host-plugin` over raw Node `http`/`ws` collapses `Pe.Host` + `t3` into one process and one origin with zero Effect version coupling.

## Decision

1. **Local SQLite WAL (Drizzle on `node:sqlite`) + Transport-Agnostic Immutable CAS:**
   - **Host is the sole SQLite writer**, owning two local WAL databases under the machine state root (never on synced drives, never inside T3's DB): `pe.db` (authority, `synchronous=FULL`) for `host_fact(seq)`, shared Human+Pea `Work` + undo (across MEP tools, Settings, and Pods), `command`/`op_attempt` with SQL `CHECK` constraints enforcing ADR 0050 open-outcome physics, atomic `Save As` `document_lineage`, `place`, and `home_write`; and `cache.db` (derived, `synchronous=NORMAL`, rebuildable) for `model_line`/`model_version`/`element_span` temporal diffs, `spatial_row` + `rtree` 3D bbox indexing, element-granular reading freshness, `fts5`, and 4-predicate smart script-queue eviction (`value`, `members` using old+new bounds, `exists`, conservative `epoch`; writes never coalesce).
   - **Drizzle (`drizzle-orm/node-sqlite`)** wrapped in one thin Effect service layer is the database access layer, using raw `sql` fragments for R-Tree/FTS5/CTEs.
   - **No SQLite inside Revit.** C# keeps in-memory `DocShadow` and `LinkedGeometryStore` (`GPK1`) packs and writes immutable hash-named local spool files via `StoredFile`; Host ingests them idempotently.
   - **Two separate histories over immutable SHA-256 CAS objects** (local folder today, cloud S3/R2/Postgres later): **Design Intent** (portable canonical JSON `Work` commits, three-way mergeable when domain validators agree) and **Witnessed Model State** (Merkle element digests, `GPK1` packs, create-only branch/siding announcements). Authored files (Pods, Settings, Pages) remain files on disk.
   - **Defer `@alchemy.run/domain` and `EffectUI`** indefinitely; collapse the Route-Kernel OS onto plain TanStack Router + `useWork()` over `/feed?after=seq`.

2. **Single-Server T3 Plugin Host + MEP-First Pe Shell (Spike-Gated):**
   - Keep `Pe.Tools` and a thin `t3code-pe` fork (~100 LOC across calm seams only: `server.ts` ~15L runtime `--plugin` hook, `http.ts` `SAMEORIGIN`, `AppRoot`/`AppSidebarLayout` `?embed=pea`; **zero lines** in `ChatView`, `ChatComposer`, `MessagesTimeline`, `Sidebar`, `ws.ts`, `Migrations.ts`, or `pnpm-workspace.yaml`).
   - `t3-pe` dynamically loads Pe's compiled `@pe/host-plugin` (`pe-plugin.mjs`) over Node `http`/`ws`, running one Node server and one origin so T3's Tailscale Serve, Guest Share, Pairing, and Auth cover `/pe/*` while isolating Effect `4.1.5` from `4.2.0`.
   - Pe's Edge PWA (`R4Frame` + MSI + slim `Pe.Host.Tray` + bare `/find` WebView2 + `@pe/browser`) stays the outer MEP shell, embedding `/_t3/?embed=pea` (plus a `[Full T3 ↗]` link and `McpAppFrame` inline cards). Do not fork T3 Electron 44 or replace Pe's MSI updater.

3. **Explicit Session Targeting Only & No-Regrets Cleanup:**
   - **No implicit session or composer selection-chip defaults anywhere** outside the in-Revit WebView; every non-WebView call requires explicit session targeting, and any leftover chip/default machinery is scrubbed.
   - Retire triple-emitted `native-effect.generated.ts` (zero prod importers) and stop checking in generated op catalogs (emit at build to `dist/`); keep one C# authority without mandating Effect Schema over Zod.
   - Collapse `@pe/kit` custom layout/cell/`master-table` wrappers onto Base UI + `cmdk` + TanStack Table/Virtual + Tailwind directly (keeping `teach*` and `revit.js`), shrink `/design-system` to a clean swatch route, adopt **CodeMirror 6** as the shared JSON/code editor, retire parked Design Automation (recording the deletion commit in the host ledger), copy `CmdTapMaker`/`Benchmarks` to Firm Drive Pods, delete pre-Pea `Pe.App` commands + `SettingsRuntime`'s duplicate schema generator, and move mechanical `repo-guards` into oxlint rules.

## Consequences

- Both Gate 0 spikes (`g0-s1-sqlite` durability/R-Tree/Drizzle DX and `g0-s2-t3-plugin` single-server plugin/iframe feel-test) must prove **feasibility and DX niceness** before Waves 1–3 cut over.
- If `g0-s2-t3-plugin` fails on iframe ergonomics, keep the same single-server plugin and evaluate mounting Pe in T3's `RightPanelSurfaceContent.tsx`; if single-process coexistence fails, fall back to a thin sidecar.
- Preserves 100% of MEP product capabilities, `Work`, `revit.js`, `teach*`, `host-world`/TLA+, `@pe/browser`, and skills while targeting ~95K–120K net prod LOC + ~26K generated + ~40K–49K test/guard removed (tracked in [docs/features/substrate/MAP.md](../features/substrate/MAP.md)).
