# 0071: Stateless reads, real-scope Work, 7-axis StateCell, and active `<WorkRoute>`

Status: accepted · Date: 2026-12-11
Supersedes: [ADR 0068](0068-post-foundation-refinements.md) direct-settings ruling (`docs/features/host/LEDGER.md`, 2026-12-09: Settings no longer bypasses Work).
Reconciles: [ADR 0063](0063-a-place-is-a-host-record-the-address-names-it.md) (restores the host Place record as the ONLY writable Place store).
Preserves: [ADR 0046](0046-a-product-lives-in-one-folder.md), [ADR 0065](0065-reset-only-rejected-host-state.md), [ADR 0067](0067-sqlite-substrate-and-t3-plugin-host.md), and [ADR 0070](0070-hybrid-tactile-ui-base.md).

## Context

Stages 1–2 landed the SQLite substrate and `@pe/ui` tactile base, leaving five coupled seams in the Host/Web read-and-Work floor:

1. **Stateful read publications and hand-wired invalidation:** `publications.ts`, `invalidations.ts`, and `completed-reads.ts` duplicate server-side cache state while web routes manually wire `peerRoute`, `watchWorks`, and `.refresh()`—still leaking stale reads across routes.
2. **Synthetic Work scopes:** `host`, `null`, and named-workspace bindings split Settings and Schedules off the real Work model, forcing duplicate editors and four null-target Host traps.
3. **Split cell projection and grids:** Web sheets recompute cell state in React and maintain separate grid/draft branches instead of projecting one host-computed cell contract onto `@pe/ui/grid`.
4. **Drifted Place ownership:** URL query codecs and `PaneScope` drifted into a second writable Place store beside the host Place record, breaking [ADR 0063](0063-a-place-is-a-host-record-the-address-names-it.md) and leaving `ranOn` observation fences unthreaded across Save As / reopen.

## Decision

1. **Stateless read door & canonical feed deps:** `POST /pe/reads/value {read, args}` returns `{value, seq, deps, ranOn, evaluation}` where `seq = facts.last` is read synchronously before `evaluate()` (shared flights join only if `facts.last === flight.seq` and abort when all waiters abort). Every invalidating `FeedEvent` carries a canonical `dep` built only by `host-contracts` constructors (`work:<workKey>`, `document:<DocumentKey>`, `file:<HomeId>/<path>`, `receipts:<DocumentKey>`, `machine`, `inventory`, `shell`). Every `leaf()` declares `dep(args)` or `"immutable"` (enforced by repo/runtime guard). Clients mark reads stale iff `fact.seq > held.seq && held.deps.includes(fact.event.dep)` (re-reading all on gap). `publications.ts` and `invalidations.ts` are deleted.
2. **Real-scope Work (`document` | `file`):** `WorkScope` is closed to `{kind: "document", document: DocumentKey} | {kind: "file", file: FileAddress}` where `FileAddress = {home: "user" | "firm" | \`project:${id}\` | \`pod:${PackageId}\`, path}`. `workKey` and `parseWorkKey` live together in `route-state.ts`. File Apply runs `expectedSha256` check → temp file → `home_write` row in SQLite → atomic rename → emit fact. `/settings` uses unified file-scoped Work (`WorkScope.file`) with file-SHA drift check on Apply and Timeline undo, superseding ADR 0068's direct-settings ruling. Schedules fold into document Work; `host` and named-workspace bindings are deleted. `pe.db` migration `0003_retire_host_and_workspace_work` deletes their orphaned rows once: it is the one exception to [ADR 0065](0065-reset-only-rejected-host-state.md)'s no-migration rule, and later retirements read rejected rows as absent under ADR 0065 again. File Apply commits the `home_write` row in its own short transaction before the rename publishes, and holds no SQLite lock across disk I/O; a rename that fails retracts the row. A Settings row is a write of its owner's `Settings/<owner>.json`; a Pod member save shares the log but never reaches `/settings` or its undo, and Pod undo passes the Pod write door.
3. **Host-computed 7-axis `StateCell` & single grid:** `stateCellSchema` (`{binding, row?, home, domain, value, model, pending, drift, freshness, source}`) and pure `stateCells(slot, {rows, work, read})` live in `host-contracts/src/agent/slots`, preserving each author’s provenance and `modelDrift` distinct from `stagedDiffersFromModel` (plus `"unknown"` on missing evidence). Product slot declarations live in `products/*/contract` (and `host-contracts` for settings) so Host, Pea, and Browser project identical cells onto `@pe/ui/grid`.
4. **Single-owner Place & active `<WorkRoute>`:** This ADR reconciles [ADR 0063](0063-a-place-is-a-host-record-the-address-names-it.md) by restoring the host Place record as the ONLY writable Place store. The URL holds `?place=<id>` plus window keys (`thread`, `facing`, `desk`, `shell`); every change is an `open` / `patch` / `retarget` / `duplicate` / `close-place` host action, and a field query string is a one-shot opener consumed by `open-place` and replaced by `?place=<id>`. `<WorkRoute>` owns address, Work, timeline, recorded history, and the `ranOn` observation fence; `PaneScope` is deleted and panes stay plain React JSX.

## Consequences

- Cross-route invalidation becomes automatic from `deps` with zero `watchWorks` or manual `.refresh()`, and Pea, Host, and Browser observe the exact same 7-axis `StateCell` state (giving Pea first-class observability without new DevTools chrome).
- Every mutable route (`/fans`, `/duct-systems`, `/rooms`, `/takeoffs`, `/families`, `/pods`, `/settings`) shares one Work model, one `@pe/ui/grid` surface, and one `<WorkRoute>` owner, deleting ~1,500+ lines of duplicate web/host state machinery.
- Pod Pages (`pe.js`) stay minimal: `pe.read`/`pe.do` remain simple, and `pe.work` is opt-in over `pe.events`.
- Breaking compile across deleted `publications.ts`, `invalidations.ts`, `PaneScope`, and `host`/`workspace` bindings is intentional so no compatibility shims survive Stage 3.
