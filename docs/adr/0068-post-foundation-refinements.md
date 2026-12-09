# 0068: Post-foundation refinements — real Pea identity, lean Drizzle SQLite, craft-preserving kit distillation, and Three.js viewer commitment

Status: accepted · Date: 2026-12-09
Amends: [ADR 0067](0067-sqlite-substrate-and-t3-plugin-host.md) (retains its core SQLite + single-server `t3-pe` architecture while correcting five scope assumptions exposed after Waves 0–3 landed at `a7745b327`). Preserves [ADR 0046](0046-a-product-lives-in-one-folder.md), [ADR 0050](0050-workflow-owns-durable-commands.md), and [ADR 0061](0061-each-fact-has-one-owner-the-timeline-is-a-view.md).

## Context

Crusade `foundation-floor-20261208` landed on `origin/main` (`a7745b327`, −109.4K raw diff / −61.2K net prod LOC) with `pe.db`, plain TanStack routes + `useWork()`, and the 8-file `t3code-pe` plugin fork (`e4fba41325`). A post-landing forensic audit and four philosophy-primed semi-cold reviews identified three ship-blocking gaps and five places where ADR 0067's original scope either over-promised or stayed unwired:

1. **Embedded T3 cannot act as Pea yet:** `mintT3RunContext()` has no production caller, so every MCP session arrives as read-only `external-mcp` and cannot author shared `Work` or write Revit. In addition, Pe's plugin claims `/mcp` (colliding with T3's own `/mcp` server) and `t3code-pe` maps ordinary paired `orchestration:operate` clients to Pe `owner`.
2. **Wave 1 shipped live SQLite alongside unwired tables and unused Drizzle:** `pe.db` (7 live tables) and `cache.db` (`reading`) are live, but 10 of 13 `cache.db` tables (digest ingest, R-Tree, FTS5, 4-predicate `queue/eviction.ts`), 4 write-only `pe.db` shadow tables, and both Drizzle schema files have zero production readers/queries, while `evidenceSha` hashes the host's own receipt rather than native SDK evidence.
3. **Several proposed cuts would quietly destroy product craft or real seams:** `Pe.Revit.SettingsRuntime` serves the live `settings.schema` contract; Settings' file-SHA + `pe.db` `home_write` undo is cleaner than forcing `useWork()` over external files; `@pe/kit` holds 4.2K LOC of irreducible Pe craft (`StateCell`, `WriteAction`, `teach*`, `attention`, CodeMirror 6, `base.css` tokens) before any table/pane/list; `frame/desk`, `frame/line*`, `solve.ts`/`measure.ts`, `move.ts`, `knobs/`, and the 3D bent-polygon section editor are intentional UX; HVAC `proximity.ts`/`heal.ts`/`topology.ts` remain live; `.NET` is already ~91% irreducible; and `host-world` remains a standing keep.
4. **3D viewer alternatives fail hard constraints:** `@speckle/viewer@2.31.14` pins `three@^0.140.0` (46 minor versions behind Pe's `three@^0.186.1`, before `THREE.BatchedMesh`) and conflicts with Pe's 3D SDF veil, glass depth-peel, solid section caps, and flow strands; Autodesk APS Viewer prohibits decompiling/self-hosting under ToS and requires cloud SVF/SVF2 translation over a frozen Three `r71` fork.

## Decision

1. **Complete single-server `t3-pe` ship readiness before further UI work (Wave A):**
   - Wire T3 run identity (`mintT3RunContext()`) so embedded T3 acts as Pea (shared `Work` authorship, Revit writes, Stop, `thread:turn` attribution).
   - Reserve `/mcp` for T3 and `/pe/mcp` for Pe; fix `t3code-pe` owner/paired-client/remote-write auth, await plugin registration on startup, fix `/_t3/pair` URL generation, and check `event.source === window.parent` in `?embed=pea`.
   - Defer `McpAppFrame` inline chat cards until Full T3 or remote Mac/mobile surfaces lack the side-by-side MEP Desk.
   - Package `t3-pe`, inference/provider lanes, auto-MCP wiring, and zero-click local Tray auth into the Windows MSI after an explicit design muse.
2. **Make SQLite honest — prune dead tables, port live queries to Drizzle, fix invariants (Wave B):**
   - Delete the 10 unwired `cache.db` tables (`model_line`, `model_version`, `element_span`, `spatial_row`, `spatial_rtree`, `element_fts`, `doc_change`, `job`, `job_dep`, `dep_state`), `queue/eviction.ts`, and the 4 write-only `pe.db` shadow tables (`command_claim`, `command_consumes`, `work_edit_path`, `recordPlace`).
   - Port the ~72 live SQLite statements to `drizzle-orm/node-sqlite` so the Drizzle schema is the sole table definition.
   - Enforce real native SDK `evidenceSha` on `op_attempt`, move the discard-epoch fence outside the DB directory with an operator reset door, add `LIMIT` to `host-facts.ts`, point the crash loop at the real `ActionJournal`, and fix `SyncDigestStore.cs` (in-memory last-write timestamp off the Revit thread + snapshot retention cap).
   - Keep `Pe.Revit.SettingsRuntime`; keep Settings on atomic file-SHA + `pe.db` `home_write` undo (make multi-binding saves atomic rather than moving Settings onto `useWork()`).
   - Keep **History (`?at=`)** as non-negotiable: benchmark live-read latency with capture on SQLite; re-enable if clean, else keep dormant until solved.
3. **Preserve product craft and focus code-floor work where leverage is real (Wave C):**
   - Keep `host-world`, `.NET / Revit` (frozen outside the targeted `SyncDigestStore.cs` fix), HVAC domain/pricing (retire only the `DrawContext` adapter shim and duplicate route wiring), `frame/line*`, `solve.ts`/`measure.ts`, `move.ts`, `knobs/`, and the 3D freehand bent-polygon section UX.
   - Drop only the **middle Desk sidebar mode** (keep Spine + Whole-Desk).
   - Restore `design-guard.test.ts` (CSS hard zeros) before distilling **`@pe/kit`** from 17.5K to a craft-preserving **~8–10K** (consolidating `collection`+`list-view`+`master-table`, `pane-resize`/overlays, and `.dl-*` CSS onto Tailwind/Base UI/TanStack while keeping `base.css` tokens, `StateCell`, `WriteAction`, `teach*`, `attention`, and CodeMirror 6).
   - Keep Pe's `three@^0.186.1` `BatchedMesh` 3D engine (trimming the 6-layer wrapper chain and 576L `scene-memory` ledger for ~−1.5K–2.3K, and selectively adopting `three-mesh-bvh`, 3D section-box gizmos, progressive orbit refinement, and 2D↔3D hypermodeling clean-room).
   - Collapse triple `/pe/*` routing in `pe-routes.ts`, merge the circular `agent-contracts` ↔ `host-contracts` pair, delete dead Wave 3 host legs and orphaned Wave 2 TLA specs, and collapse `ShellCut` stamps onto `seq` while preserving its three native-write / Save-As / tab safety fences.

## Consequences

- Closes the real P0 gap (embedded T3 acting as Pea) and stops half-wired substrate drift ("No Both Exist").
- Prevents wasted rewrites in `.NET`, HVAC domain math, 3D viewer replacement, and blessed shell interactions.
- Channels UI simplification into `@pe/kit` distillation and surgical cleanup (~−12K to −16K real prod LOC) with CSS and route guards restored before edits begin.
