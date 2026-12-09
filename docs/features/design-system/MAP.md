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
| `ub-specs` | done 2026-12-09 | `ts/packages/ui/src/*/SPEC.md`, `ts/packages/ui/COHESION.md` | seven specs with behaviors → rule citations, API, falsifiers, budget, drops, owner questions; cohesion pass struck two superseded features (canvas strip, tour step) and gave every shared rule one owner | `ts/packages/ui/` |
| `ub-platform-spike` | done 2026-12-09 | `.artifacts/handoffs/ui-cleanroom-20261209/spike-platform/` | Chrome 159 facts on `interestfor` targets, `showPopover({source})` anchors for spans/SVG, inline nesting under `transform`/`overflow`, dialog-in-popover inertness, `command` capture, `focusgroup`, top-layer motion | |
| `ub-ground` | landed 2026-12-09 (`d4b76c776`), loss audit applied (`audit-ground.md`) | `ts/packages/ui/src/ground/` | ceiling green (244/249); Tailwind compile emits only the ladder classes; theme boot with no wrong-scheme frame; loss audit clean | `ts/packages/ui/src/ground/`, `ts/packages/ui/tests/ground.test.ts` |
| `ub-overlay` | landed 2026-12-09 (`be0759d16`), loss audit applied (`829a2c765`, drive `overlay-drive/results-fix.json`) | `ts/packages/ui/src/overlay/` | ceiling green; B1–B10 of the overlay spec on a real page in Chrome 159; loss audit clean | `ts/apps/web/src/design-system/` |
| `ub-list` | landed 2026-12-09 (`c8586f920`, four faces), audit applied (`7cf5f770a`), 577 at ceiling | `ts/packages/ui/src/list/` | ceiling green; 10k-row drive p95 ≤ 16.7 ms scroll frame; keyboard law, 4-stage Escape, table sort/filter, palette, menu with submenu from one collection; loss audit clean | |
| `ub-tracer` | done 2026-12-09 (`b84651c38`): /find and most of /fans on `@pe/ui`, kit routes pixel-identical, 14 gaps costed in `tracer-gaps.md`, net-delta re-baselined with routes/work/ui.css roots | `ts/apps/web/src/frame/one-find.tsx`, `ts/apps/web/src/routes/find.tsx`, one product route (`/fans`) | the first real routes on `@pe/ui` end to end, measuring consumer glue lines against the net-delta ratchet before pane/write/teach implement | |
| `ub-pane-write-teach` | all landed 2026-12-09: write 516 (audit applied), pane 276 (compressed), teach 254 (compressed); ui total 2,566 | `ts/packages/ui/src/{pane,write,teach}/`, `ts/packages/web-kernel/src/attention/` | split floors 220/80 and lips, inner floor never widens outer; armed button → busy → outcome with one pending owner; `commandfor` dispatcher drives the same button from a test; reach paint; `Alt+/` Foldout manual with live map; kernel attention ≤ 160 lines | |
| `ub-editor` | landed 2026-12-09 (`378ad7e93`, ported at 444 vs kit's 947; ceiling set from it; three kit schema-walk bugs fixed against the generated catalog; no separate loss audit, the port read kit) | `ts/packages/ui/src/editor/` | lint and completion against the real `revit.catalog.loaded-families` schema; ceiling 700 | |
| `ub-frame` | landed 2026-12-09 in two halves (frame `a38ecf112`, work seam merged at `86e15d73c`): Split dock under the solver, Menu pickers, manual on Alt+/ beside the tool, move on view transitions, roster hover through the kernel's attention; the Inputs sheet on write's Cell through an 11-line adapter, `/settings` and `/rooms` end to end, Write to Revit as a write plan button carrying the Work handle (a pre-existing Plan validation break, fixed). F1–F10 and S1–S9 owed in `tracer-gaps.md`; the swatch rebuild moved to `ub-routes` | `ts/apps/web/src/frame/`, `ts/apps/web/src/work/` | desk (Spine + Whole only), line, One Find, `move` re-derived on `@pe/ui`; net-delta green | `/find` and `/pods` 0 px; unported tool sheets 0 px light; dock, manual, cell, switch, plan and held-act drives in `frame-drive/` and `work-drive/` |
| `ub-routes` | open | `ts/apps/web/src/routes/*`, `ts/products/*/web/` | each route ported with a browser drive and screenshot pair; zero `@pe/kit` imports; net-delta green | |
| `ub-delete-kit` | open | `ts/packages/kit/`, guards | kit directory gone; Base UI and cmdk out of the lockfile; `design-guard` and `kit-census` guards rewritten against `@pe/ui` | |

Roles: three (spec writer, implementer, loss auditor) for `overlay`, `list`, `write`; two (implementer from spec + filtered rulings, then loss auditor) for `ground`, `pane`, `teach`; `editor` is ported in place against its spec with one auditor. Loss audits are a ruling matrix (active `LEDGER` line → preserved with proof | owner-approved drop | missing), seeded from `.artifacts/handoffs/ui-cleanroom-20261209/rulings-<family>.md`, and port the kit behavioral tests they cite.

## Deletion criteria

- Delete this map when `ub-delete-kit` lands; promote surviving `Tried & rejected` lines to the design-system ledger.

## Risk tier per surface

- **High-stakes (non-author review before landing):** `write/` armed actions and command dispatcher (Pea presses the same controls), `ub-routes` for `/settings` and `/ops` (host writes), `ub-delete-kit`.
- **Routine (trailing review):** everything else; loss audits are the gate instead.

## Decision log

- 2026-12-09, owner: Chromium/WebView2 only; minimal LOC non-negotiable; build the clean-room shape; model stance mostly Opus, Neon for outside perspective.
- 2026-12-09, orchestrator after the cold review (`objections-neon.md`): accepted a net-delta ratchet across kit + ui + web-kernel + frame + product web (`tests/net-delta.test.ts`, baseline 40,214); struck the canvas scrollbar strip (superseded by native scrollbars, L15) and the spotlight tour (the tutorial is the Foldout manual, L53) that the precedent briefs had carried; `commandfor` names are the UI-level action seam (human, tutorial, Pea press the same control), not Pea's command protocol; a tracer route port runs after ground+overlay+list; two roles for ground/pane/teach, editor ported in place; ceilings lowered to the spec estimates (total 3,000).
- 2026-12-09, orchestrator after three precedent readers: zero Base UI in `@pe/ui`; TanStack Virtual stays; `content-visibility` rejected as a virtualizer above ~1k rows; `react-resizable-panels` v4 allowed for splits if the pane spec wants it; palette is the one list in a native dialog; `commandfor` is the single action-name seam; WebMCP deferred (Origin Trial).
- 2026-12-09, orchestrator at the ground merge: the net-delta baseline carries `@pe/ui`'s ceiling total (40,214 + 3,000) as strangler headroom, because kit and ui coexist until `ub-delete-kit`; the `+ 3_000` is dropped and the sum re-measured at that slice. Ground's implementer, blind to kit by rule, guessed the shadow layer lists and took the hairline hue from L23's intent; the merge pasted kit's shipped three-layer shapes (so a press still interpolates) and the `:root` hue. Rule going forward: values the spec cites as "verbatim" from the old base are the orchestrator's to paste at merge, not the implementer's to reconstruct.
- 2026-12-09, orchestrator after the list first build (855 for two faces vs 550): a Neon cold read (`coldread-list-spec.md`) plus re-checked consumer counts struck 14 list spec rows with no consumer or a rejected design (COHESION "List spec cuts"); the search address shape moves to `@pe/agent-contracts` (already the public contract) and ui's own codec goes; the list ceiling is reset from the compression round's measured floor, not from the estimate.
- 2026-12-09, orchestrator after four Neon cold reads (`coldread-{write,pane,teach,editor}-spec.md`): every read's evidence was re-checked on the cited consumer lines before ruling; pane, teach and editor lost unconsumed rows (COHESION sections of the same names); write's registry shape pivoted (names opt-in, registry lives with its owner, `press` carries a payload, cells hold their own pending, plans render `{sentence, rows}`); every ceiling is held until its build measures and reset from measurement, never from a read's estimate.
- 2026-12-09, orchestrator after the list loss audit: the list and write browser drives were written inside worktrees' gitignored `.artifacts/` and were lost at `tools/clean.py`; from now on drives write to the main checkout's `.artifacts/handoffs/ui-cleanroom-20261209/<family>-drive/` by absolute path, and worktree artifacts are copied out before cleaning. The list fix round re-runs its drives there. Audit rulings in COHESION "List loss audit, rulings".
- 2026-12-09, orchestrator at the tracer landing: coexistence is two Tailwind entries plus a 21-line seam in `apps/web/src/ui.css` that dies with kit (COHESION "Strangler coexistence"); the ratchet gained the app's routes, work and the seam as roots and was re-measured there, since that is where strangler glue lives; the app ships unminified CSS until overlay drops its `anchored()` query (family gap round); `ub-frame` takes the WorkRoute frame, the StateCell adapter with its shared routes, subject/mention wiring, and Write to Revit.

