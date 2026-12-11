# 0069: The UI base is rebuilt clean-room on the Chromium platform at the theoretical minimum of code

Status: superseded by [ADR 0070](0070-hybrid-tactile-ui-base.md) · Date: 2026-12-09
Amends: [ADR 0068](0068-post-foundation-refinements.md) (replaces its Wave C "craft-preserving `@pe/kit` distillation" with a clean-room rebuild; its Wave A and B decisions stand). Preserves [ADR 0046](0046-a-product-lives-in-one-folder.md) and the surface doctrine in `docs/design/SURFACE-PHILOSOPHY.md`.

## Context

ADR 0068 planned to distill `@pe/kit` from 17.5K to ~8–10K prod LOC in place, under a keep-list of about 25 named files. The owner rejected that as the old topology smuggled into new work and ruled (2026-12-09): the goal is an entirely new, clean UI base; minimal code is non-negotiable; the target is the theoretical minimum that keeps the spirit of existing capabilities; the web UI runs only in Chromium/WebView2.

Three measured facts made a rebuild cheaper than a trim:

1. **The consumer contract is small.** 140 files import kit through 33 export paths and 178 named exports; the ten most-used paths carry most of it (`.artifacts/handoffs/ui-cleanroom-20261209/consumers.md`). Of 54 authored `.dl-*` classes, 11 appear outside kit.
2. **The platform now does the overlay layer.** On current WebView2 (Chromium 158) and the checkout's test browser (Chrome for Testing 159) native Popover, CSS anchor positioning with `position-try-fallbacks`, `popover="hint"` + `interestfor` + `interest-delay-*`, `<dialog closedby>`, `commandfor`/`command`, `focusgroup`, and scroll-driven animations are all unflagged. Three cold readers costed every kit behavior against primary sources: overlays ~360–530 LOC total, lists/tables/scrollbar/panes ~500–800, write/teach ~700–1,100, versus 17.5K today. Complete 2026 app kits on headless primitives measure 2.1K–3.2K LOC on cloned source.
3. **Base UI is no longer load-bearing.** `@base-ui/react@1.6` renders every overlay through Floating UI and portals (12.4K library LOC), and portals defeat native nested-popover light dismiss.

## Decision

1. **New package `@pe/ui`** (`ts/packages/ui`) replaces `@pe/kit`. Kit is deleted when its last importer moves; nothing in `@pe/ui` imports `@pe/kit` or `@base-ui/react` (guarded in `tests/ceiling.test.ts`).
2. **Clean-room per family** (`ground`, `overlay`, `list`, `pane`, `write`, `teach`, `editor`): a spec writer who has not read kit writes `SPEC.md` from the surface philosophy, `house`, the family's ledger rulings, the consumer-need census, Modern Web Guidance, and the precedent sheet; an implementer builds from the spec only; a loss auditor, the only role that reads kit, lists old behaviors and checks each against the new code. Later review rounds look for cohesion threads across families.
3. **Browser policy:** Chromium/WebView2 only. Baseline Newly available features are used without polyfills or fallback branches. Overlays render inline in the top layer, never through portals.
4. **LOC ceilings are a product rule.** `ts/packages/ui/tests/ceiling.test.ts` holds per-family ceilings (initially ground 250, overlay 300, list 600, pane 250, write 900, teach 300, editor 900; total 3,500) that only go down. Behaviors and dated ledger rulings carry over; files, class names, and APIs do not.
5. **One collection, four faces.** One keyboard-navigable virtual collection in `list/` serves list, table body, palette, and menu/context menu inside a native popover or dialog.
6. **One action name.** Effects that leave the route are `<button commandfor command="--pe.…">` so the human, the tutorial, and Pea press the same control through one capture dispatcher. WebMCP registration is deferred until it leaves Origin Trial.
7. **Landing:** strangler by route. `@pe/ui` lands beside kit; the frame (desk, line, find) ports first, then routes one at a time; the done condition is zero `@pe/kit` imports, at which point kit, `design-guard.test.ts` class ownership lists, and `kit-census.guard.test.ts` are deleted or rewritten against `@pe/ui`.

The Wave C "surgical floor" items of ADR 0068 that are not UI (host `/pe/*` routing collapse, `agent-contracts` ↔ `host-contracts` merge, `ShellCut` on `seq`, `DrawContext` retirement, Altshul–Tsal sharing) remain as routine `close` work on disjoint files. The 3D `scene/` trim is its own later campaign against the spatial ledger.

## Consequences

- Roughly 17.5K prod LOC of kit becomes ≤ 3.5K, with Base UI and `cmdk` leaving the web dependency graph when kit is deleted.
- Kit's `design-guard` class-ownership rules survive as spec inputs (declared once, hover never moves layout, no native titles, token hard zeros) and are re-expressed against `@pe/ui` when kit dies.
- Firefox and Safari are not supported for the web UI.
- Risk accepted: a lost ruling is the clean-room failure mode; the loss audit per family and the ledger's dated one-liners are the mitigation.
