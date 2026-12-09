# UI base clean-room map

Effort: replace `@pe/kit` with `@pe/ui` per [ADR 0069](../../adr/0069-ui-base-cleanroom.md). Branch `ui-base`. Precedent sheet, consumer census and reader reports: `.artifacts/handoffs/ui-cleanroom-20261209/`.

## Nouns and invariants

- **family**: one directory of `@pe/ui` with one `SPEC.md`, one ceiling, one loss audit.
- **spec writer / implementer / loss auditor**: three fresh threads per family; only the auditor reads `@pe/kit`.
- **ceiling**: `ts/packages/ui/tests/ceiling.test.ts`; only goes down.
- **face**: a presentation of the one collection (list, table, palette, menu).
- Invariants: no portals for overlays; no `@pe/kit` or `@base-ui/react` imports; every behavior in a spec cites a philosophy rule or a dated ledger line; every spec names its falsifiers.

## Ordered deletable slices

| Slice | Status | Disjoint file set | Falsifier | Observed paths |
|---|---|---|---|---|
| `ub-specs` | open | `ts/packages/ui/src/*/SPEC.md` | every family has a SPEC with behaviors → rule citations, API sketch, mechanism, falsifiers, budget, drops, open questions; a cohesion pass by the orchestrator finds no behavior specified twice | `ts/packages/ui/src/` |
| `ub-ground-overlay` | open | `ts/packages/ui/src/{ground,overlay}/` | ceilings green; a real page in the checkout browser shows nested popovers, `interestfor` tooltips at 350/200 ms, a dialog, a corner floater, a tour step; loss audit clean | `ts/apps/web/src/design-system/` |
| `ub-list` | open | `ts/packages/ui/src/list/` | 10k-row list at 60 fps scroll, keyboard law, 4-stage Escape, table sort/filter, scrollbar marks, palette, menu with submenu all from one collection | |
| `ub-pane-write-teach` | open | `ts/packages/ui/src/{pane,write,teach}/` | split floors 220/80 and lips; armed button → busy → outcome with one pending owner; `commandfor` dispatcher drives the same button from a test; attention ring; `Alt+/` | |
| `ub-editor` | open | `ts/packages/ui/src/editor/` | schema-driven lint and completion against a real C#-owned schema | |
| `ub-frame` | open | `ts/apps/web/src/frame/`, `ts/apps/web/src/design-system/` | desk (Spine + Whole only), line, One Find on `@pe/ui`; `/design-system` swatch rebuilt from `@pe/ui` | |
| `ub-routes` | open | `ts/apps/web/src/routes/*`, `ts/products/*/web/` | each route ported with a browser drive and screenshot pair; zero `@pe/kit` imports | |
| `ub-delete-kit` | open | `ts/packages/kit/`, guards | kit directory gone; Base UI and cmdk out of the lockfile; guards rewritten against `@pe/ui` | |

## Deletion criteria

- Delete this map when `ub-delete-kit` lands; promote surviving `Tried & rejected` lines to the design-system ledger.

## Risk tier per surface

- **High-stakes (non-author review before landing):** `write/` armed actions and command dispatcher (Pea presses the same controls), `ub-routes` for `/settings` and `/ops` (host writes), `ub-delete-kit`.
- **Routine (trailing review):** everything else; loss audits are the gate instead.

## Decision log

- 2026-12-09, owner: Chromium/WebView2 only; minimal LOC non-negotiable; build the clean-room shape; model stance mostly Opus, Neon for outside perspective.
- 2026-12-09, orchestrator after three precedent readers: zero Base UI in `@pe/ui`; TanStack Virtual stays; `content-visibility` rejected as a virtualizer above ~1k rows; `react-resizable-panels` v4 allowed for splits if the pane spec wants it; palette is the one list in a native dialog; `commandfor` is the single action-name seam; WebMCP deferred (Origin Trial).
