# Hybrid tactile UI base map

## Nouns and invariants

- **Integration base:** `origin/main` (`5c4a3301e`, Waves A/B closed; verified baseline green: 30/30 `pnpm verify` passed) + `@pe/ui` from `ui-base` (`072dc5f94`) + non-UI Wave C commits (`15af45a1a`, `75dda8f07`, `63c8c9025`, `72ab02e4e`, selective `85124ade7`).
- **Facade rule:** `@ui-sdk/react@0.1.0-beta.24` and `@ui-sdk/core@0.1.0-beta.24` may be imported ONLY inside `ts/packages/ui`. Zero imports of `@pe/kit`, `@base-ui/react`, or `@ui-sdk/core` `createHistory` anywhere in the repo.
- **In-place top layer:** Every overlay renders in-place via native `showPopover()` / `<dialog>` so DOM-scoped `AttentionScope` (`host.contains(node)`) reaches into open popovers and drawers.
- **Host-first grid:** The `@pe/ui` 2D Excel grid delegates commits, refusals, drift, and undo/redo to the caller's Host Work store; it owns only cursor, selection range, active draft, and TSV clipboard.
- **Keepers:** Revit facsimile (`ts/apps/web/src/revit/revit.css`, `/design-system/revit`), Design System Swatch (`/design-system`), and all product engineering math (`ts/products/*/domain`, `ts/products/*/web` calcs/drawings).
- **5-Line Seam Contract for `w1-host-floor`:**
  1. Single param decode in Effect router + `serveDeclaredRoute`.
  2. Single `ShellBasis` `(incarnation, epoch, seq)` + `cut[d].basis` SoT.
  3. Persist before publish + Inventory identity floor.
  4. Single `ShellBasis` per trace.
  5. Delete `decodeParams`, `inventoryBasis`, `runsBasis`, `uniformVector`.
- **5-Line Seam Contract for `w1-dev-proxy-localhost`:**
  1. Canonical authority `127.0.0.1:<localPort>`.
  2. Redirect exact `Host: localhost:<localPort>` only for top-level GET app docs with absent or exact localhost Origin + valid optional checkout marker.
  3. `307` before cookie mint/proxy dispatch.
  4. Explicitly exclude API/WS/CORS/Page assets AND `/family/readings`, `/families/readings`, `/schedules/readings`.
  5. Keep foreign hosts/origins/markers at `403`.

## Ordered deletable slices

Wave: 0 w0-docs-adr-map
Wave-Status: 0 CLOSED
Estimate: w0-docs-adr-map 0.5h +240L +

Wave: 1 w1-ui-base-onto-main w1-host-floor w1-dev-proxy-localhost
Wave-Status: 1 CLOSED
Estimate: w1-ui-base-onto-main 2.0h -14000L -
Estimate: w1-host-floor 1.5h -400L -
Estimate: w1-dev-proxy-localhost 0.5h +45L +

Wave: 2a w2a-scene-cache w2a-desk-middle-drop-hvac
Wave-Status: 2a CLOSED
Estimate: w2a-scene-cache 1.0h -970L -
Estimate: w2a-desk-middle-drop-hvac 1.5h -300L -

Wave: 2b w2b-contracts-fold
Wave-Status: 2b CLOSED
Estimate: w2b-contracts-fold 1.5h -350L -

Wave: 3a w3a-ui-manifest-contract
Wave-Status: 3a CLOSED
Estimate: w3a-ui-manifest-contract 0.5h +40L +

Wave: 3b w3b-ui-sdk-tactile-controls w3b-ui-cleanroom-grid w3b-ui-guards-ungolf
Wave-Status: 3b CLOSED
Estimate: w3b-ui-sdk-tactile-controls 3.0h +600L +
Estimate: w3b-ui-cleanroom-grid 2.5h +450L +
Estimate: w3b-ui-guards-ungolf 1.5h +150L +

Wave: 4 w4-visual-regressions w4-design-system-swatch
Wave-Status: 4 ACTIVE
Estimate: w4-visual-regressions 1.5h +100L +
Estimate: w4-design-system-swatch 2.0h +250L +

| Slice | Owns (paths) | Falsifier / Proof |
|---|---|---|
| `w0-docs-adr-map` | `docs/adr/0069-ui-base-cleanroom.md`, `docs/adr/0070-hybrid-tactile-ui-base.md`, `docs/features/design-system/MAP.md`, `docs/features/design-system/LEDGER.md` | ADR 0069 superseded note + ADR 0070 + MAP + LEDGER match `docs` skill format; baseline `5c4a3301e` (`30/30` `pnpm verify`) recorded. |
| `w1-ui-base-onto-main` | Port `ui-base` (`072dc5f94`) `@pe/ui` + web/product `@pe/kit`→`@pe/ui` cutover onto `origin/main` (`5c4a3301e`), deleting `ts/packages/kit` | `tsc --noEmit`, `ts/tests/repo-guards`, `@pe/ui` & `@pe/web` unit tests green; zero `@pe/kit` imports. |
| `w1-host-floor` | Port `75dda8f07` + `63c8c9025` (`ts/apps/host/src/**` `/pe/*` routing & `ShellCut` on `seq`, honoring the 5-line seam contract) | Host contract/unit tests green; Opus high-stakes invariants preserved. |
| `w1-dev-proxy-localhost` | `ts/apps/web/dev-proxy.ts`, `ts/apps/web/tests/dev-proxy.test.ts` (honoring the 5-line seam contract) | Tests prove exact `Host: localhost:<localPort>` top-level GET app docs return `307` to `http://127.0.0.1:<localPort><url>` before cookie mint/proxy dispatch while API/WS/CORS/assets, `/family/readings`, `/families/readings`, `/schedules/readings`, and foreign hosts/origins/markers stay `403`. |
| `w2a-scene-cache` | Port `15af45a1a` (`ts/apps/web/src/scene/**`, prod fixtures) | Scene unit tests + 3D fixture smoke green; 4→1 LRU cache, `-1.15 MB` fixtures removed. |
| `w2a-desk-middle-drop-hvac` | Selective port of `85124ade7` onto `@pe/ui` (`ts/apps/web/src/frame/**`, `ts/products/{fans,ducts,duct-systems}/**`) | Desk has Spine + Whole-Desk only (no middle sidebar); HVAC friction math deduped; Fans/Ducts tests green. |
| `w2b-contracts-fold` | Port `72ab02e4e` + guard fix from `a37672117` (fold `@pe/agent-contracts` into `@pe/host-contracts/agent`) | Full workspace typecheck + repo guards green; `@pe/agent-contracts` deleted. |
| `w3a-ui-manifest-contract` | `ts/pnpm-workspace.yaml`, `ts/packages/ui/package.json`, `ts/packages/ui/tests/ceiling.test.ts` (delete), `ts/packages/ui/tests/net-delta.test.ts` (retire UI line cap) | Pin `@ui-sdk/core@0.1.0-beta.24` and `@ui-sdk/react@0.1.0-beta.24` (plus `@types/react >= 19.2.10`), declare `@pe/ui/tactile` + `@pe/ui/grid` exports, retire `ceiling.test.ts` + UI LOC cap in `net-delta.test.ts`; workspace install + typecheck green. |
| `w3b-ui-sdk-tactile-controls` | `ts/packages/ui/src/tactile/**` (wrap `@ui-sdk/react@0.1.0-beta.24` Popover, Dialog/Drawer, Combobox, Cascading Menu, Slider, Sortable/DnD + entry/exit motion + backdrop blur) | Controls work in headless Chromium: nested popover Escape chain, `AttentionScope` reach from inside popovers, blurred drawer exit anim, combobox click-open stays open, drag-drop reorder clean. |
| `w3b-ui-cleanroom-grid` | `ts/packages/ui/src/grid/**` (promote `4cb8b804f` `variant-native/grid-core.ts` + `grid.tsx` on `@tanstack/react-virtual`, fixing 28px drift label overlap) | Grid tests + Chromium drive prove 350×12 virtual scroll, Arrow/Tab/Enter nav, typed-char edit, Shift+Arrow 2×2 range, Ctrl+C/V TSV, async Host refusal + drift + Pea staging. |
| `w3b-ui-guards-ungolf` | Fix code-golf smells (`floater.tsx` `style.cssText +=` leak, `hint.tsx`, `tutorial.tsx`); extend `ts/packages/ui/tests/ground.test.ts` + `ts/scripts/oxlint-boundaries.js` (single owner) + facade guard (no direct `@ui-sdk/*` outside `@pe/ui`, no `createHistory`) | Repo guards pass; negative guard tests confirm direct `@ui-sdk/*` import in `apps/web` or `createHistory` import fails CI. |
| `w4-visual-regressions` | Fix Fable visual regressions (Newsreader serif, clean non-permanent scrollbars, `/fans` floaters & collapsed-globe resize grip, manual map label collisions, duplicate `All-systems rules` pane) | Headless Chromium visual + interactive pass across `/`, `/fans`, `/duct-systems`, `/duct-loss`, `/rooms`, `/takeoffs`, `/families`, `/settings`, `/pods` in light & dark modes (0 console errors, 0 layout-shift loops). |
| `w4-design-system-swatch` | Upgrade `/design-system` Swatch showcasing every `@pe/ui/tactile` control & `@pe/ui/grid` + verify `/design-system/revit` intact | Headless Chromium visual + interactive pass across `/design-system` and `/design-system/revit` in light & dark modes (0 console errors, 0 layout-shift loops). |

## Deletion criteria

- `ts/packages/kit` deleted (0 importers).
- `ts/packages/agent-contracts` deleted (0 importers; consolidated into `@pe/host-contracts/agent`).
- `ts/packages/ui/tests/ceiling.test.ts` deleted and UI LOC cap in `ts/packages/ui/tests/net-delta.test.ts` retired (replaced by facade + craft guards).
- Middle Desk sidebar mode deleted.
- Temporary spike worktree (`t3/compare-ui-sdk-native-grid-spike`) stays untouched until owner confirms promotion after Crusade completes.

## Risk tier per surface

- **High (non-author review required before landing):** `ts/apps/host/src/**` (`w1-host-floor`), `ts/apps/web/dev-proxy.ts` (`w1-dev-proxy-localhost`, security ingress), `ts/packages/host-contracts/**` (`w2b-contracts-fold`, public contract).
- **Medium (driver visual + interaction journey proof required):** `ts/packages/ui/**`, `ts/apps/web/src/frame/**`, `/design-system`, `/design-system/revit`, `/fans`, `/duct-systems`, `/duct-loss`, `/families`, `/rooms`, `/takeoffs`, `/settings`, `/pods`.
- **Low (automated suite + purger):** `ts/apps/web/src/scene/**` (`w2a-scene-cache`), docs/ledgers.

## Decision log

- 2026-12-11, baseline: Verified `origin/main` (`5c4a3301e`) green with 30/30 `pnpm verify` passing.
- 2026-12-11, owner: Split Stages 1–2 into this autonomous Crusade and hold Stage 3 (`WorkRoute` auto-invalidation + 7-axis observability) for interactive muse first.
- 2026-12-11, owner: Adopt Hybrid UI base (`@ui-sdk/react@0.1.0-beta.24` behind `@pe/ui` + owned clean-room `@tanstack/react-virtual` 2D grid), keep Revit facsimile and Design System Swatch.
- 2026-12-11, owner (Wait Point #1): Retire both `ts/packages/ui/tests/ceiling.test.ts` and `ts/packages/ui/tests/net-delta.test.ts`'s UI line cap; staffing mix is Codex for `integrator`/slogging cutover only, Neon mostly, and Opus/Fable for high-taste UI and high-stakes cold reviews.
