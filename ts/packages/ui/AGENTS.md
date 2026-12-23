# @pe/ui

The UI base, built clean-room from behavior specs. It replaced the retired `@pe/kit`, deleted in `w1-ui-base-onto-main` (`b23411211`, 2026-12-11).

## Rules

- **Craft & boundary guards, no LOC golf.** `ts/tests/repo-guards/src/ui-ground.guard.test.ts` and `ts/scripts/oxlint-boundaries.js` enforce single-owner boundaries (no `@pe/kit`, no `@base-ui/*`, no `@radix-ui/*`, no direct `@ui-sdk/*` outside `@pe/ui`, no `createHistory`, hover-never-moves-layout, token hard zeros). Count what the platform, Tailwind v4, or TanStack already does before writing a line.
- **Chromium/WebView2 only** (root `AGENTS.md`, Browser policy). Native Popover, CSS anchor positioning, `interestfor`, `commandfor`, `focusgroup`, `<dialog closedby>`, scroll-driven animations. No polyfills, no `@supports not` branches, no portals for overlays (the top layer handles stacking; nested popover rules are native only when rendered inline).
- **No `@base-ui/react`.** Its overlays are Floating UI + portals, which conflict with the rule above.
- **One primitive per job** (`docs/design/SURFACE-PHILOSOPHY.md` P1). One keyboard-navigable collection in `list/`; menu, table body, palette and context menu are that collection inside a native popover or dialog.
- **Behaviors and ledger rulings carry over, files do not.** Each family's `SPEC.md`, as amended by `COHESION.md`, is the contract; it cites the philosophy rule and ledger line behind every behavior and names its falsifiers.

## Families

| Dir        | Owns                                                                                                          |
| ---------- | ------------------------------------------------------------------------------------------------------------- |
| `ground/`  | tokens (`@theme`), type ladder, ink, hairline, top-layer motion CSS                                           |
| `overlay/` | tooltip (`Hint`), `Floater`, `Subject` frame (interactive Popover/Dialog/Drawer live in `tactile/`)           |
| `tactile/` | `@ui-sdk/react`-backed Popover, Dialog, Drawer, Combobox, cascading Menu, Dual Slider, Sortable/DnD           |
| `grid/`    | owned `@tanstack/react-virtual` 2D Excel grid riding `list/keys`, `list/scroll`, `ground`, and `write`        |
| `list/`    | the collection (virtual, sections, keys, selection, search), table face, scrollbar marks, palette, menu faces |
| `pane/`    | Surface → Split → Pane, floors, lips, pane rail                                                               |
| `write/`   | armed button, state cell, outcome line, inputs, chips, command names, key scopes                              |
| `teach/`   | attention ring, key hints, tutorial (`Alt+/`)                                                                 |
| `editor/`  | CodeMirror 6 JSON editor with C#-owned schema, read-only `Code`                                               |

Cross-family rulings: `COHESION.md`. Durable decisions live in `docs/features/design-system/LEDGER.md`. Decision: [ADR 0070](../../../docs/adr/0070-hybrid-tactile-ui-base.md) (superseding ADR 0069).
