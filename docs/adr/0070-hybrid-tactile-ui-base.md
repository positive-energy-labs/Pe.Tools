# 0070: Hybrid tactile UI base — Vercel UI SDK controls behind `@pe/ui` and an owned clean-room 2D grid

Status: accepted · Date: 2026-12-11
Supersedes: [ADR 0069](0069-ui-base-cleanroom.md) (keeps its `@pe/ui` package boundary, `@pe/kit` deletion, Chromium-only policy, and in-place top-layer overlays; replaces its hard LOC ceilings and pure hand-rolled interactive controls).
Preserves: [ADR 0046](0046-a-product-lives-in-one-folder.md), [ADR 0068](0068-post-foundation-refinements.md) Waves A/B, and `docs/design/SURFACE-PHILOSOPHY.md`.

## Context

Two parallel clean-room runs tested opposite poles of ADR 0068/0069: trimming `@pe/kit` in place left 14.4K LOC and CSS regressions, while rebuilding `@pe/ui` from scratch under a hard 2,541-line `ceiling.test.ts` ratchet hit 3.0K LOC at the cost of code-golf hacks (`floater.tsx`, `hint.tsx`, `tutorial.tsx`) and dropped visual craft (scrollbars, display typography, floater collisions).

A clean-sheet evaluation and live side-by-side browser spike (`/ui-spike-proto`, commit `4cb8b804f`) then tested `@ui-sdk/react@0.1.0-beta.24` (`@ui-sdk/core@0.1.0-beta.24`) against owned Chromium 158+ primitives on a 350×12 MEP parameter matrix with async Host Work staging, drift, refusal, and held Synchronize:

1. **Bundle size and dependency count are secondary** for a local Chromium/WebView2 desktop app; 2-year iteration speed, small maintainable repo code, tactile physical polish (entry/exit motion, depth/blur, drag-drop), and agent observability matter most.
2. **Hand-rolled complex controls are a subtle bug farm.** In live mouse testing, 2 of 4 hand-rolled native controls failed edge cases automated checks missed (`Picker` auto-popover light-dismiss race on `<input>` click; `ReorderList` double-displacement), whereas `@ui-sdk/react`'s Combobox, Drawer, Slider, Cascading Menu, and Sortable worked reliably on first use while rendering popups in place via `showPopover()` (preserving DOM-scoped `AttentionScope`).
3. **Experimental library grids do not beat a clean-room grid.** On the 2D Excel matrix, `@ui-sdk/core`'s `@experimental` grid behaviors tied our plain reducer + `@tanstack/react-virtual` in repo code (391L vs 400L) while adding `definePrimitive` ceremony, `PartProps` typing friction, and `scrollMargin` discrepancies.
4. **Rejected alternatives:** `@base-ui/react` 1.9 still portals overlays to `<body>` via Floating UI (breaking `AttentionScope` and nested-popover light dismiss); RevoGrid paywalls fill-handle, multi-sort, and checklist/slider filters behind Pro.

## Decision

1. **`@ui-sdk/react` behind `@pe/ui` for tactile controls:** `@pe/ui` wraps `@ui-sdk/react@0.1.0-beta.24` (`@ui-sdk/core@0.1.0-beta.24`) for interactive controls (Popover, Dialog/Drawer with entry/exit animations and backdrop blur, Combobox, Cascading Menu, Slider, Sortable/DnD). Product routes and `apps/web` import controls from `@pe/ui`, never `@ui-sdk/*` directly, isolating pre-1.0 beta churn to one facade.
2. **Owned clean-room 2D Excel Grid in `@pe/ui`:** `@pe/ui` owns one keyboard-first virtualized 2D grid built on `@tanstack/react-virtual` and a plain reducer (Arrow/Tab/Enter navigation, typed-char edit, Shift+Arrow ranges, Ctrl+C/V TSV clipboard, async Host Work staging/refusal/drift). `@ui-sdk/core`'s `@experimental` grid behaviors are not used.
3. **Host Work remains the single writable state plane:** `@ui-sdk/core`'s `createHistory` is explicitly forbidden (guarded in repo tests). Undo/redo, staged edits, provenance, and held acts belong exclusively to Host Work.
4. **Replace LOC ceilings with craft and boundary guards:** Both `ts/packages/ui/tests/ceiling.test.ts` and the UI line cap in `ts/packages/ui/tests/net-delta.test.ts` are retired. Repo guards enforce the real invariants instead: no `@pe/kit` or `@base-ui/react`, no direct `@ui-sdk/*` imports outside `@pe/ui`, no `createHistory`, token hard zeros, hover-never-moves-layout, and Revit facsimile + Design System Swatch integrity.
5. **Non-UI Wave C wins land on `main` alongside `@pe/ui`:** 4→1 3D scene cache, single-pass `/pe/*` routing & `ShellCut`, `@pe/agent-contracts` fold into `@pe/host-contracts/agent`, middle Desk sidebar removal, and canonical `307` dev-proxy redirect from `localhost:<port>` to `127.0.0.1:<port>` on top-level browser navigations.

## Consequences

- Pe gains physical, tactile controls with first-class entry/exit animations and reliable pointer/focus semantics without giving up `AttentionScope` or owning fragile hand-rolled combobox/DnD state machines.
- Pre-1.0 `@ui-sdk/*` API churn is contained inside `ts/packages/ui` and pinned to `@ui-sdk/core@0.1.0-beta.24` / `@ui-sdk/react@0.1.0-beta.24` in `pnpm-workspace.yaml` catalog; `@types/react` bumps to `≥ 19.2.10`.
- The Design System Swatch (`/design-system`) serves as the visual generalization gauge across every `@pe/ui` primitive, and `/design-system/revit` remains an untouched keeper.
- Stage 3 (declarative `WorkRoute` auto-invalidation and the 7-axis engineering observability plane) builds cleanly on this base without mixing UI-kit churn and Host-contract churn.
