# Stage 3 work-seam, 7-axis observability and real Revit proof map

Live crusade map for Stage 3 (base SHA `92bb1e693e4a03e32db1ac20ac25799c0076056f`, [ADR 0071](../../adr/0071-stateless-reads-real-scope-work-and-active-work-route.md)). Supersedes the closed Product declaration map (`90dbe51e`, preserved in git history).

## Nouns and invariants

Five settled seam contracts govern every wave verbatim:

### Seam 1 — Stateless Read Door
```
POST /pe/reads/value {read, args} -> {value, seq, deps: string[], ranOn: RanOn (typed, not unknown), evaluation}
seq = facts.last read synchronously before evaluate(); never after
shared flight: join only if facts.last === flight.seq; abort when every waiter aborts
deps = sorted unique Leaf.dep(args) over the trace; immutable leaves contribute none
client: stale <=> fact.seq > held.seq && held.deps.includes(fact.event.dep); gap => re-read all
```

### Seam 2 — Canonical Feed Dependency Keys
```
every invalidating FeedEvent carries dep, built only by host-contracts constructors
dep = work:<workKey> | document:<DocumentKey> | file:<HomeId>/<path> | receipts:<DocumentKey> | machine | inventory | shell
a cause is readable before its fact commits (Work: same tx; files: after write; marks: after mark moves)
every leaf() declares dep(args) or "immutable"; a repo/runtime guard fails one that declares neither
nothing invalidates a read except a fact (invalidations.ts is deleted; no cache serves state older than a committed fact)
```

### Seam 3 — Real-Scope Work (Zero `host` / null / named-workspace binding)
```
WorkScope = {kind:"document", document: DocumentKey} | {kind:"file", file: FileAddress}
FileAddress = {home: "user"|"firm"|`project:${id}`|`pod:${PackageId}`, path /* relative to the home */}
workKey <-> parseWorkKey live together in route-state.ts; file Work uses kind:"file" (route-independent: one file = one Work)
apply(file) = expectedSha256 check -> write temp file -> home_write row in SQLite -> atomic rename -> emit fact
no host or named-workspace binding; unresolved project home refuses at bind; Schedules fold into document Work (verify MAX_SAVED_BYTES); one-time cleanup deletes orphaned route/target: and route/workspace:* rows via ADR 0065 reset path
```

### Seam 4 — Host-Computed 7-Axis StateCell & Single Grid (`@pe/ui/grid`)
```
stateCellSchema = {binding, row?, home: Placement, domain: DomainData, value, model, pending, drift, freshness, source}
  - preserves human vs pea provenance distinctly (never collapsed to "work")
  - preserves modelDrift (model changed beneath baseline) distinct from stagedDiffersFromModel (staged != model), plus "unknown" on missing evidence
stateCells(slot, {rows, work, read}) is pure and lives in host-contracts/src/agent/slots
slot declarations (fans, duct-systems, rooms, settings) live in products/*/contract (or host-contracts for settings); Host, Pea, and Browser project the exact same cells
rows come from read args (the Place's subject fields), never React state; slot.from and URL links stay web-side
```

### Seam 5 — Single-Owner Place & Active `<WorkRoute>`
```
the host Place record is the ONLY writable Place store (restores ADR 0063)
URL = ?place=<id> + window keys (thread, fixture, facing, desk, shell)
every change = open / patch / retarget / duplicate / close-place host action
a field query string is a one-shot opener only, consumed by open-place and replaced by ?place=<id>
<WorkRoute> owns address, Work, timeline, recorded history, and ranOn observation fence (PaneScope deleted); panes stay plain React JSX
```

## Ordered deletable slices

### Wave 1 — Docs, ADR 0071, MAP, Host Hygiene & Public Contracts (High-Stakes Triad)

Wave: 1 crusade/work-seam-revit-proof-20261211-w1-docs-adr0071-map crusade/work-seam-revit-proof-20261211-w1-host-owed-hygiene crusade/work-seam-revit-proof-20261211-w1-contracts-reads-and-feed-deps crusade/work-seam-revit-proof-20261211-w1-contracts-work-scope-and-state-cells
Wave-Status: 1 CLOSED
Estimate: crusade/work-seam-revit-proof-20261211-w1-docs-adr0071-map 1.0h 250L +
Estimate: crusade/work-seam-revit-proof-20261211-w1-host-owed-hygiene 3.0h 80L -
Estimate: crusade/work-seam-revit-proof-20261211-w1-contracts-reads-and-feed-deps 4.0h 220L +
Estimate: crusade/work-seam-revit-proof-20261211-w1-contracts-work-scope-and-state-cells 4.0h 220L +

| Slice | Observed paths | Falsifier |
| --- | --- | --- |
| `w1-docs-adr0071-map` | `docs/adr/0071-stateless-reads-real-scope-work-and-active-work-route.md`, `docs/features/routes/MAP.md`, `docs/features/{host,routes}/LEDGER.md` | `ts/tests/repo-guards` passes; zero private host/tool names in diff. |
| `w1-host-owed-hygiene` | `ts/apps/host/src/{pe-routes.ts,pe-path.ts,request-identity.ts}` + tests | `createPeRoutes().fetch` routes via `serveDeclaredRoute`; `%2F`/`%5C` refused in `normalizePePath`. |
| `w1-contracts-reads-and-feed-deps` | `ts/packages/host-contracts/src/agent/{feed.ts,value.ts,reading.ts}`, `ts/packages/host-internal/src/reads/evaluator.ts`, `ts/apps/host/src/{feed.ts,pe-services.ts,builtin-inputs.ts}` | Stateless read schema + canonical `dep` constructors compile; `leaf()` guard rejects missing `dep`/immutable; missing feed facts emit. |
| `w1-contracts-work-scope-and-state-cells` | `ts/packages/host-contracts/src/agent/{route-state.ts,settings.ts,slots/sheet.ts,product.ts}` + tests | `WorkScope` (`document` \| `file`), `workKey <-> parseWorkKey` round-trip, pure `stateCells(...)` preserves `human`/`pea` and `modelDrift`. |

### Wave 2 — Host Cutover & Pure Slot Migration (Pending)

Wave: 2 crusade/work-seam-revit-proof-20261211-w2-host-stateless-reads-cutover crusade/work-seam-revit-proof-20261211-w2-host-file-work-and-settings-cutover crusade/work-seam-revit-proof-20261211-w2-product-slots-to-contracts
Wave-Status: 2 CLOSED
Estimate: crusade/work-seam-revit-proof-20261211-w2-host-stateless-reads-cutover 3.0h 350L -
Estimate: crusade/work-seam-revit-proof-20261211-w2-host-file-work-and-settings-cutover 3.0h 300L 0
Estimate: crusade/work-seam-revit-proof-20261211-w2-product-slots-to-contracts 2.0h 200L +

| Slice | Observed paths | Falsifier |
| --- | --- | --- |
| `w2-host-stateless-reads-cutover` | `ts/apps/host/src/reads/{index.ts,door.ts,history.ts}`, `ts/apps/host/src/{call-route.ts,command-reads.ts,builtin-inputs.ts}`, `ts/packages/mcps/src/pea/{capability-tools.ts,capability-projections.ts}` | `publications.ts`, `invalidations.ts`, `completed-reads.ts` deleted; `POST /pe/reads/value` returns `{value, seq, deps, ranOn, evaluation}`; Pea uses stateless reads. |
| `w2-host-file-work-and-settings-cutover` | `ts/packages/host-internal/src/sqlite/{pe-db.schema.ts,pe-db-work.ts,retained.ts}`, `ts/apps/host/src/{route-workspace.ts,settings.ts,tiered-settings.ts,work-receipt-feed.ts,schedule-actions.ts,action-journal.ts,reads/work-timeline.ts,pe-routes.ts}` | Unified file-scoped Work for Settings + Pods with atomic temp→SQLite→rename; `host`/`workspace` bindings deleted; orphaned rows cleaned via ADR 0065. |
| `w2-product-slots-to-contracts` | `ts/products/{fans,duct-systems,rooms}/contract/src/**` | Pure slot declarations live in product contracts; Host reads project `StateCell[]` from Place `rows` args. |

### Wave 3 — Radical Web Floor Collapse (`work/`, `frame/`, `@pe/ui/grid`, Single-Owner Place) (Closed)

Wave: 3 crusade/work-seam-revit-proof-20261211-w3-web-stateless-feed-and-hooks crusade/work-seam-revit-proof-20261211-w3-web-active-work-route-and-place crusade/work-seam-revit-proof-20261211-w3-web-sheet-and-families-grid-cutover
Wave-Status: 3 CLOSED
Estimate: crusade/work-seam-revit-proof-20261211-w3-web-stateless-feed-and-hooks 2.5h 300L -
Estimate: crusade/work-seam-revit-proof-20261211-w3-web-active-work-route-and-place 2.5h 300L -
Estimate: crusade/work-seam-revit-proof-20261211-w3-web-sheet-and-families-grid-cutover 2.0h 220L 0

| Slice | Observed paths | Falsifier |
| --- | --- | --- |
| `w3-web-stateless-feed-and-hooks` | `ts/apps/web/src/work/{feed.ts,use-read.ts,use-work.ts,use-timeline.ts,cell-handle.ts}` | `feed-client.ts`, `feed-snapshot.ts`, `host-read.ts`, `host-reading.ts`, `use-reading.ts`, `route/host-value.ts` deleted; staleness driven solely by `fact.seq` + `deps`. |
| `w3-web-active-work-route-and-place` | `ts/apps/web/src/work/{work-route.tsx,search-params.ts}`, `ts/apps/web/src/frame/{navigation.tsx,line-scope.tsx}`, `ts/packages/web-kernel/src/revit/{observation.tsx,element-target.ts,element-menu.tsx}` | `route-work.tsx`, `subject-param.ts`, `PaneScope` deleted; URL holds `?place=<id>` + window keys; `ranOn` observation fence threaded. |
| `w3-web-sheet-and-families-grid-cutover` | `ts/apps/web/src/work/{sheet.tsx,sheet-model.ts}`, `ts/products/families/web/src/pivot-grid.tsx` | Host-computed `StateCell[]` renders on `@pe/ui/grid` with distinct `human`/`pea` badges and `modelDrift` alarm; ADR 0070 decision 2 closed. |

### Wave 4 — Route Cutovers, Product Boundary Cleanup & Minimal `pe.js` (Closed)

Wave: 4 crusade/work-seam-revit-proof-20261211-w4-routes-fans-ducts-settings crusade/work-seam-revit-proof-20261211-w4-routes-families-pods-root crusade/work-seam-revit-proof-20261211-w4-routes-rooms-takeoffs-packages crusade/work-seam-revit-proof-20261211-w4-ducts-boundary-and-pe-js
Wave-Status: 4 CLOSED
Estimate: crusade/work-seam-revit-proof-20261211-w4-routes-fans-ducts-settings 1.5h 180L -
Estimate: crusade/work-seam-revit-proof-20261211-w4-routes-families-pods-root 1.5h 180L -
Estimate: crusade/work-seam-revit-proof-20261211-w4-routes-rooms-takeoffs-packages 1.5h 180L 0
Estimate: crusade/work-seam-revit-proof-20261211-w4-ducts-boundary-and-pe-js 1.5h 160L 0

| Slice | Observed paths | Falsifier |
| --- | --- | --- |
| `w4-routes-fans-ducts-settings` | `ts/apps/web/src/routes/{fans.tsx,duct-systems.tsx,settings.tsx}` | Plain JSX inside `<WorkRoute>`; `settings.tsx` ~70L unified file editor; zero `peerRoute`/`watchWorks`/`.refresh()`/`<PaneScope>`. |
| `w4-routes-families-pods-root` | `ts/apps/web/src/routes/{families.tsx,pods.tsx,__root.tsx}` | `<WorkRoute>` cutover + unified file editor for Pods; zero TanStack Router component-export warnings. |
| `w4-routes-rooms-takeoffs-packages` | `ts/products/{rooms,takeoffs}/web/**`, `ts/apps/web/src/routes/{rooms.tsx,takeoffs.tsx}` | Screen composition moved into product packages and cut over cleanly to `<WorkRoute>`. |
| `w4-ducts-boundary-and-pe-js` | `ts/products/ducts/{contract,web}/**`, `ts/products/{fans,duct-systems}/web/**`, `ts/apps/host/src/pages/pe.js` | Duct-systems-only files moved out of `ducts/web`; neutral types in `ducts/contract`; minimal opt-in `pe.work` in `pe.js`. |

### Wave 5 — Real Revit Drives on `windows-desk`, Preemptive Backlog Fixes & Zoom-Out Redesigns (Pending, 8.0h)

| Slice | Observed paths | Falsifier |
| --- | --- | --- |
| `T-revit-baseline` | `dotnet/Pe.Revit.Tests`, `dotnet/Pe.App.CloseModel.Tests` | `pe-revit test` passes on `windows-desk` (408 + 2 tests). |
| `RJ1` (REQUIRED) | `/fans`, `/duct-systems`, Pea MCP | Live Revit 2026 proving triangle: upstream `deps` auto-invalidation w/ zero `watchWorks`, model mutation → stale-plan refusal retaining intent, Save As / reopen → `ranOn` refuses borrowing newer opening. |
| `RJ2` (REQUIRED) | `/families`, `@pe/ui/grid`, Pea MCP | Live Revit matrix + `route:families.edit` + `human`/`pea` provenance + `modelDrift` + native apply + independent readback. |
| `RJ3` (BEST-EFFORT / NON-BLOCKING) | `/rooms`, `/takeoffs` | Cutover drive attempted; per owner ruling, park as `Owed` rather than burning time if outdated UX/flow fights us. |
| `RJ4` (REQUIRED) | `/pe/mcp`, `pe.db`, `/settings`, Aperture | Live Pea turn + `settleStep` wire evidence in `pe.db` + `route:settings.edit` file-scoped Work + file-SHA drift + Apply + Undo + `held` on Synchronize/Overwrite. |
| `RJ5` (REQUIRED dev-lane) | `SyncDigestStore.cs`, `icacls` ACL fence, native History | Wave A/B owed `windows-desk` proofs: live `SyncDigest` retention cap, `P62` ACL-denied fence, native History read-only, Windows NTFS fixture witnesses. |

## Deletion criteria

- `publications.ts`, `invalidations.ts`, `completed-reads.ts`, and `publication` reading kind are deleted.
- `host` and `workspace` Work bindings, `admits()`, `storedWorkKey`, and orphaned `route/target:` / `route/workspace:*` rows are deleted.
- `feed-client.ts`, `feed-snapshot.ts`, `host-read.ts`, `host-reading.ts`, `use-reading.ts`, `route/host-value.ts`, `route-work.tsx`, `subject-param.ts`, `PaneScope`, duplicate Settings JSON editor, and `settings` draft branch are deleted.
- Zero `peerRoute`, `watchWorks`, `.refresh()`, or TanStack Router component-export warnings remain in `ts/apps/web/src/routes/`.
- All required `windows-desk` Revit drives (`T-revit-baseline`, `RJ1`, `RJ2`, `RJ4`, `RJ5`) pass; `RJ3` (`/rooms`, `/takeoffs`) is attempted and either passes or is parked as `Owed`.

## Risk tier per surface

- **Integrity:** Stateless read `seq` ordering and canonical `dep` emission, atomic file-scoped Work Apply (`expectedSha256` + temp→SQLite→rename), `ranOn` observation fence across Save As / reopen, and `held` Synchronize/Overwrite gates.
- **Contract:** `POST /pe/reads/value` response shape, `WorkScope` (`document` | `file`), `stateCellSchema` 7-axis projection shared across Host, Pea, and Browser, and ADR 0063 Place-action navigation.
- **Presentation:** `@pe/ui/grid` rendering of `human`/`pea` provenance and `modelDrift` alarms, plain JSX `<WorkRoute>` panes, and best-effort `/rooms` & `/takeoffs` cutovers.

## Decision log

- 2026-12-11, owner ([ADR 0071](../../adr/0071-stateless-reads-real-scope-work-and-active-work-route.md)): adopt one uniform Work model (`document` | `file`) across every mutable route including `/settings`, superseding ADR 0068's direct-settings ruling (`docs/features/host/LEDGER.md`, 2026-12-09).
- 2026-12-11, owner: `/rooms` and `/takeoffs` drives are best-effort / non-blocking — cut both over cleanly to `<WorkRoute>` and attempt a drive, but park as `Owed` if outdated UX/flow fights us; all other routes (`/fans`, `/duct-systems`, `/families`, `/pods`, `/settings`, Pea MCP + held acts, Wave A/B dev-lane invariants) are required.
- 2026-12-11, owner: observability is built for Pea first (zero new DevTools chrome in Stage 3; clean plug-in seam for future `<TanStackDevtools plugins={[...]} />`); `pe.js` stays minimal with opt-in `pe.work` over `pe.events`.
