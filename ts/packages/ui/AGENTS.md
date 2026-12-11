# @pe/ui

The UI base, built clean-room from behavior specs. It replaced the retired kit, deleted at `ub-delete-kit` (2026-12-09).

## Rules

- **Theoretical minimum code.** `tests/ceiling.test.ts` holds per-family ceilings and the total. Ceilings only go down. Count what the platform, Tailwind v4, or TanStack already does before writing a line.
- **Chromium/WebView2 only** (root `AGENTS.md`, Browser policy). Native Popover, CSS anchor positioning, `interestfor`, `commandfor`, `focusgroup`, `<dialog closedby>`, scroll-driven animations. No polyfills, no `@supports not` branches, no portals for overlays (the top layer handles stacking; nested popover rules are native only when rendered inline).
- **No `@base-ui/react`.** Its overlays are Floating UI + portals, which conflict with the rule above.
- **One primitive per job** (`docs/design/SURFACE-PHILOSOPHY.md` P1). One keyboard-navigable collection in `list/`; menu, table body, palette and context menu are that collection inside a native popover or dialog.
- **Behaviors and ledger rulings carry over, files do not.** Each family's `SPEC.md`, as amended by `COHESION.md`, is the contract; it cites the philosophy rule and ledger line behind every behavior and names its falsifiers.

## Families

| Dir        | Owns                                                                                                          |
| ---------- | ------------------------------------------------------------------------------------------------------------- |
| `ground/`  | tokens (`@theme`), type ladder, ink, hairline, top-layer motion CSS                                           |
| `overlay/` | popover, tooltip, dialog, floater, tour step                                                                  |
| `list/`    | the collection (virtual, sections, keys, selection, search), table face, scrollbar marks, palette, menu faces |
| `pane/`    | Surface → Split → Pane, floors, lips, pane rail                                                               |
| `write/`   | armed button, state cell, outcome line, inputs, chips, command names, key scopes                              |
| `teach/`   | attention ring, key hints, tutorial (`Alt+/`)                                                                 |
| `editor/`  | CodeMirror 6 JSON editor with C#-owned schema, read-only `Code`                                               |

Cross-family rulings: `COHESION.md`. The effort map was swept into `docs/features/design-system/LEDGER.md` when kit was deleted (Git: `a36b260c0:docs/features/design-system/MAP.md`). Decision: ADR 0069. Precedent and budgets: `.artifacts/handoffs/ui-cleanroom-20261209/PRECEDENT.md` (disposable; the MAP carries what survives).
