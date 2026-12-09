# Cohesion rulings across the seven specs (2026-12-09)

Read with each family's `SPEC.md`. Where a spec and this file disagree, this file wins; the implementer leaves a one-line comment at the exception naming the spec row it amends. Items marked **owner** are open until the owner rules; build the recommended default meanwhile.

## Struck from the specs (superseded rulings the briefs carried)

1. **No canvas scrollbar strip.** Native scrollbars are the ruling (LEDGER L15, 2026-12-08) and supersede the 2026-10-24 strip (L80–L82). `list/` drops rows 44–48, `strip.tsx`, the "hide native bar" clause of row 19, and strip CSS. `Scroll` stays as the scroll owner: a context carrying the scroller element for the virtualizer, nothing more; row height is ground's `--spacing-row`, gutters `--spacing-gutter` (the list has no tokens of its own). `ground/` sets the native bar once: `scrollbar-width: thin; scrollbar-color: var(--line-2) transparent` on `[data-scroll]` (2 lines). The N8 minimap for lists is owed, not built.
2. **No tour step.** `overlay/` drops rows 24–25 and `TourStep`. The tutorial is the "Foldout manual" (L53, L69, L674): a measured live map plus index, shared controls and the selected region's reference, drawn as one sheet. `teach/` owns the sheet (a held `popover="manual"` from `overlay/`) and the 8-line ring on the current region (an anchored manual popover, `pointer-events: none`). **Owner** question A below covers the one presentation change teach proposed.

## One owner per rule

3. **Top-layer motion CSS** lives in `ground/` (row 15). `overlay/` drops row 19's 22 lines and uses it.
4. **Damage paint** `[data-damage]` lives in `ground/` (row 14) for DOM and SVG. `list/` row 27 keeps only the "trail word yields before the title" layout rule; `teach/` drops row 4's paint and keeps F1's property allow-list as the guard; `write/` row 25 already defers.
5. **Attention fills.** `ground/` paints _control_ state: `[aria-selected=true]`, `[aria-pressed=true]`, `[aria-current=page]`, `:focus-visible`. `teach/` paints _subject_ reach: `[data-reach=selected|hover|cited|lit|landed]` and `[data-subject]:hover`, with the ladder tokens from ground. `ground/` row 12 drops its `[data-reach]` selectors and wording; `teach/`'s rung vocabulary is canonical (`lit` is the indirect rung). `list/` row 26 drops its own ladder: a row is a subject mark (`data-subject`, `data-reach` from the kernel) and an option (`aria-selected`), so it inherits both.
6. **Planes** `data-ground="page|artifact|recess|desk"` live in `ground/` (ground Q3, pane B26 consumes).
7. **Rail height.** `pane/` declares `--rail-h: 40px` once in its own CSS (L50's control-plus-gutter supersedes the 24 px of L646/647). `ground/`'s tier-4 list already hands it to pane.
8. **Hints.** `overlay/` owns `Hint`, `useHint`, `HintHost`. `write/`'s `Button` takes `hint?: string` and composes `Hint` (overlay Q6), so no call site wires `interestfor`. Refusal reasons and icon-only labels go through the same prop.
9. **Dialogs** are declared at pane or route level and opened by `commandfor` id (overlay Q1); a dev assertion throws when a `Dialog` renders inside `[popover]`. The palette's dialog is frame-level.
10. **Scroll seam.** A `Pane` body with `scroll="auto"` renders `list/`'s `Scroll`. Dependency direction is `pane → list`, never the reverse.
11. **Empty state.** `list/` row 29 renders `write/`'s `Empty` for its two stories (`list → write`; `write` never imports `list`; the choice cell's `pick` is a render prop).
12. **Copy feedback** in `editor/`'s head band is a `write/` `Button` whose act returns ok, so the outcome mark is free (editor Q4).
13. **Fold marker.** `pane/` sets `data-folded="<lip name>"` on a folded side's wrapper (outside the `<Activity hidden>`); `teach/` reads it to list folded regions at the lip's rect.
14. **Revit target declarations** move to `@pe/web-kernel/revit/element-target.ts` beside their reader (teach Q1). Subject-attention state moves to `@pe/web-kernel/attention/` under a **160-line ceiling** added to `tests/ceiling.test.ts` when the teach implementer lands (teach Q6).
15. **Context menu anchor.** **Owner** question B. Default: a context menu anchors to the thing right-clicked (`closest('[data-subject], [role=gridcell], [role=option]')`, or a picture's `SubjectFrame`), never to the pointer. `list/` rows 35 and 39 drop the zero-size pointer placeholder; `Menu`'s `at` becomes `{ anchor: Element }`.
16. **Switcher** is `write/`'s (list drops it). **Key glyphs** are `teach/`'s; `write/` owns chord strings and `useKeys`. `list/` binds navigation keys through `@tanstack/react-hotkeys` directly (navigation is not a command).
17. **`piece` / `move`** view-transition choreography is the app frame's, re-derived in `ub-frame` under the net-delta ratchet (ADR 0068 keep).
18. **Inner floors never widen an outer side** (L696, the Pea dock case). `pane/` adds this to its browser drive: a nested split declaring a 643 px floor inside a 400 px side must not push the outer side past 400 px; sides use `min-inline-size: 0` plus their own clamp.

## Defaults taken (re-openable by the owner)

- ground: drop Newsreader italic and Plex Mono 500; body rung stays `small` (12/20); `colorOf` returns the CSS colour string; wash 12% judged on the swatch.
- overlay: drop floater edge-drag; folded floater bounded by the viewport; tour focus only on a named move.
- list: single sort key; drop the completion ghost and caret anchoring; `/` does nothing when no pane holds focus; menus move by the collection cursor, not `focusgroup`; column-head hover workbench kept.
- pane: fold-versus-stack reconciled as B4+B5 (**owner** question D); column splits under floor fold or scroll; sections are native `<details name>`; bands replace the obstacle selector (the picture avoids only overlay floaters); no rail overflow menu; floors clamp up to rail thickness.
- write: `held` shows as a refusal carrying the host's sentence, `detached` leaves no outcome; Pea's presses wear the pea word; "written" is the transient ok receipt; choice cells use list's menu face; row verbs get command names; outcome stays until the next press.
- editor: Ajv options `{ strict: false, allErrors: true, allowUnionTypes: true }` exported once from `@pe/host-contracts` and imported by host and editor; draft-04 schemas compiled as the host does, named in a comment; mermaid kept, lazy; `closed` is a caller prop defaulting to true.

## Ceilings after the specs

| Family  | Spec estimate after strikes | Ceiling |
| ------- | --------------------------: | ------: |
| ground  |                        ~250 |     250 |
| overlay |                        ~215 |     250 |
| list    |                        ~500 |     550 |
| pane    |                        ~211 |     250 |
| write   |                        ~635 |     700 |
| teach   |                        ~235 |     280 |
| editor  |                        ~607 |     700 |
| total   |                      ~2,650 |   3,000 |

## Owner questions (recommendation first)

- **A. Tutorial presentation.** Keep the Foldout manual as one fixed sheet with the live map (your 2026-10-26 pick), plus a ring on the selected region. Teach proposed an anchored card per region instead. Inspect: the teach drive's step 2 once built.
- **B. Context menu anchor.** To the thing you right-clicked, not the pointer (SURFACE-PHILOSOPHY I4 read strictly). The alternative is the platform convention at the pointer.
- **C. One search model for tables too.** Words plus pills with `not`/`empty`, dropping the table's separate parsed grammar (L155) and comparisons until a consumer asks. You asked for one unified search on 2026-11-19.
- **D. Narrow width.** A split with a foldable side folds (last-focused stays open); only a split with no foldable side stacks. This reconciles "collapsed rail always" (L73) with "a side that cannot hold its floor stacks" (L644).
- **E. Blur commits a cell.** Yes, since typing is the decision (L175) and Escape is the way out. The alternative is Enter-only.

## Merge rulings (2026-12-09, orchestrator)

- **Opacity guard.** Ground's authoring guard bites only on partial opacities (`opacity-50`); `opacity-0`/`opacity-100` pass as row 15's fade pair, which is how overlay's unfolded floater draws a closed popover in flow.
- **Focus after a dialog closes the popover that opened it** (overlay drive B3): focus lands on the body. Open question F below; the loss audit proposes the fix if it fits the ceiling.
- **Nearest row faces the anchor** (overlay B5): the spec said "last row"; the built rule is "the row nearest the anchor", which is what the spec meant for a bar at the bottom.
- **Not honored by overlay, carried to the loss audit:** L150 floater docking order; L98 final Tab exits and closes.
- **F6 `focusgroup` on a popover root is allowed** (overlay B10 refuted the spec's prohibition).

## Owner question F (ruled by default, 2026-12-09)

F. When a dialog opened from a popover closes, focus returns to the nearest surviving trigger up the chain (the popover's own trigger), never the body. Taken as the reversible default; the owner may reverse on the swatch.

## Ground loss audit, applied (2026-12-09, `audit-ground.md`)

- **Honored at merge:** heading weight 600 on `text-title|head|display` (L196); damage keeps its 9% alarm fill (L89); `[data-ground]` carries the page `--on` so the page plane rule folds away. Ground sits at the 249 ceiling.
- **Conscious drops:** the −0.01em heading tracking; the kit alias tokens nobody reads.
- **Spec amendments owed (need lines ground does not have):** SVG damage stroke at 2.5px (L89, 1 line); the artifact edge as a border rather than an inset shadow, so rows and sticky heads paint over it and damage paint replaces the same layer (0 lines, changes ground SPEC row 9); the three dash styles need a class or attribute (`data-dash="seam|reference|void"`, ~9 lines) before ducts migrates, since five ducts files draw seams and references with them.
- **Kit behaviours with no owner yet:** pointer cursor on pressables (write's Button, 1 line); the one disclosure chevron (pane's `<details>` marker, pane budget); Revit facsimile `--rv-*` colours must re-home in the product that draws them before `ub-delete-kit`.
- **Hairline hue:** shipped kit value `#2e2922` kept; L23's `#353028` was never shipped. The owner judges on the swatch.

## Owner questions G–I

G. An open menu or select trigger (`aria-expanded="true"`) looked pressed in kit. Keep that fill (1 ground line, recommended) or leave open state to the popover alone?
H. The tray's compact type scale had an owner verdict (S2, 2026-10-14) but no ledger line and conflicts with L611's one scale. Recommended: drop it; the tray uses the one ladder.
I. `data-surface="sheet"` (a page with a float lift) maps to `artifact` in ground, changing its colour and lift at `ts/apps/web/src/frame/desk/desk.tsx`. Recommended: accept; a sheet is an artifact plane.

## Overlay loss audit, applied (2026-12-09, `audit-overlay.md`)

- **Fix round at the 250 ceiling:** F (focus to the nearest surviving trigger, ~5 lines); `Popover` takes an optional `id` so code can open and close it by id like `Dialog` (10 consumer files drive popovers today; L204 close-after-choice); a popover taller than the viewport scrolls inside (`max-block-size` + `overflow: auto`, drive row); a dialog caps at 32rem; the floater grip draws a glyph; an SVG mark hint sets `aria-description` on the mark. Paid for by deleting `Dialog.open` (callers use `getElementById(id)?.showModal()`, rule 9: dialogs open by id) and the hint `pointerout` handler.
- **Ruling: hints do not count as open overlays.** `overlayOpen()` ignores hints, so the frame's Escape never waits on a stray hint. Kit never counted tooltips.
- **Moved to other families:** L150 floater docking order → pane (bands replace kit's obstacle list); L199/L185 picker width (18–20rem, viewport-capped) → list's Menu face; L114 a popover about the picture selection renders inside the picture's `SubjectFrame`.
- **Conscious drops:** L98 "final Tab exits and closes" (click popovers close on Escape or outside press); L104 status text in floaters; the dialog close ✕; the two deleted kit guards; closed popover bodies stay mounted (spec's choice, L48/L670), the cell mounts its picker only on edit.

## List spec cuts (2026-12-09, orchestrator after `coldread-list-spec.md`, consumer counts re-checked)

The list family's first build measured 855 lines for rows 1–37 against a 550 ceiling. The cold read found rows with no consumer and one divergence from a public contract; the orchestrator verified each count against `ts/apps/web/src` and `ts/products/*/web/src` before striking.

- **Struck, zero consumers:** rows 32–36 (header pickers, Shift+F, cell edit, `cellMenu`, locked columns; all seven `<Table>` call sites are flat read-only, the two real grids `families/pivot-grid.tsx` and `families/matrix-columns.tsx` are bespoke); row 37 except the two-line row-damage rollup (L1007 doubts stacking); rows 40–41 (submenus, safe triangle); row 42's 300 ms checkable delay; row 22's `stick: "bottom"`; row 28's failed-row underline; the `note` row kind (rows 10–11).
- **Struck, design rejected by the owner (L954, search redesign owed):** rows 3, 15, 17, 18 (field pills, Backspace reopen, completion menu, snapshot/restore). No consumer passes `fields`; pills reach the address only through kit's own search box. The list keeps a plain search input with counts (row 17's six-line core) and the Escape cascade collapses to two stages (row 14).
- **Address shape is agent-contracts', not ui's:** `@pe/agent-contracts/list-search.ts` owns the search address (`keywords`, `pills: {field, op, value}`, codec, refusal). `list/` drops `queryCodec` and shapes `Query` as `{ keywords, pills }` with that pill shape so the app passes the address through unchanged. Row 6 keeps only `useDeferredValue`.
- **Kept on evidence:** rows 1, 2, 4, 5 (fuzzy for the palette), 7, 9–13, 16, 19–25, 29–31, 38, 39, 43 (picker width 18–20rem now lives here, from overlay).
- **Open, settled by the tracer route (`ub-tracer`):** row 25's single-line row vs consumers' `sub` lines and inline actions (`duct-systems/web/src/screen/bar.tsx:368`, `apps/web/src/work/pending-edits.tsx:44`); whether a 2–30 item Menu goes through `Scroll` and the virtualizer at all (the Menu face may render the collection's view plainly); row 8's hotkeys-only rule if `keys.ts` grows past its estimate.
- **Ceiling:** reset from the compression round's measured floor plus the Menu and Palette estimate, not from the spec's guess. Owner question J below.

## Owner question J

J. The list ceiling was 550 from a pre-build estimate; the first honest build of two faces is 855 and the cold read believes 700 after cuts. Recommended: set the ceiling at the measured floor after the cuts above and say the number plainly, rather than trim behaviours to a guessed figure.

- **Overlay fix round landed (`829a2c765`, 250/250):** F is built as a pre-open move (focus leaves the popovers the dialog is about to close, onto the nearest surviving `commandfor` trigger, so the platform's own restore lands there). Not proven: restore when the opener's popover was opened with `showPopover({source})` and has no trigger; a popover that fits neither side shifts into the viewport and covers its trigger (B11).

## Teach spec cuts (2026-12-09, orchestrator after `coldread-teach-spec.md`, cited lines re-checked)

- **Struck, owned elsewhere:** row 4 (damage paint is ground's, rule 2 above; teach adds nothing); row 15's chord (`Alt+/` is the frame's, `apps/web/src/frame/r4.tsx:51`; teach exposes `Tutorial` open/close by id, the frame binds the key); row 14's DOM scraping of controls (teach lists a region's controls from write's `commands()` registry and its gestures from the scope's declared `ScopeGesture[]`, never from the DOM, which misses programmatic keys and contradicts write SPEC row on the registry).
- **Struck, the spotlight by another name:** rows 16 and 18 (arrow stepping between regions, a ring and an anchored step card per region). The tutorial is the Foldout manual (L53): a sheet whose body is the list family's `List` of regions, each row naming the region, its controls and keys; choosing a row never operates the workspace (row 17 stays as the rule). Keyboard movement is the list's own.
- **Amended, consumers need more:** `SubjectText` parts take `{ id, connector? }` and a shared footnote owner so two subjects on one line number once (`products/ducts/web/src/subject-text.ts:14`, `products/duct-systems/web/src/screen/inbox.tsx:249`); `Key` renders gestures as well as chords: `pointer: click | double-click | drag | right-drag | wheel | pinch` with optional `keys` (`web-kernel/src/scene/gestures.ts:107`).
- **Name collision:** the desk's own `data-reach` (`apps/web/src/frame/desk/desk.tsx:129`) renames to `data-desk-reach` at `ub-frame`; teach's `data-reach=selected|hover|cited|lit|landed` keeps the name.
- **Frame behaviour to fix at `ub-frame`:** `r4.tsx:284` hides the live tool while the tutorial face shows; the Foldout manual sits beside the tool and never hides it.
- **Attention:** `web-kernel/src/attention.tsx` already exists at 104 lines; the 160 cap stands and is measured, not raised, when teach lands.
- **Ceiling:** 280 stands until the build measures; the cold read expects ~290–310 uncut-by-this-section and less after it.

## Pane spec cuts (2026-12-09, orchestrator after `coldread-pane-spec.md`, consumer counts re-checked)

- **Struck, zero consumers:** B18 `tabs`, B27 `band`, B19 `meta` (no `<Pane>` call site passes them; `busy`, `ground` and `head` are what they pass); B29's fold and `<details name>` grouping on `Section`; B15's container-query rail collapse (one multi-item rail, `apps/web/src/scene/picture/picture.tsx:567`); B30 `content-visibility: auto`.
- **Struck, owned by the frame:** B5 (which side stays open at narrow width). The frame's solver (`apps/web/src/frame/solve.ts:169-188`) already decides; `Split` only exposes the state.
- **Amended, the frame needs it today (`apps/web/src/frame/r4.tsx:155-180`):** `Split` takes controlled `size`/`onSize` and `folded`/`onFold` per side with a `collapseBelow` threshold on a side, and `ground` (a `data-ground` plane, free from ground); `Pane` takes `ground`, `head={false}`, and optional `id`/`title`. The root work owner and `workAttributes` stay in the frame (`routes/__root.tsx:194`, `route/loading-context.tsx:11`); `useWork` reads them.
- **Ceiling:** 250 stands until the build measures; the cold read expects 360–380 with the amendments. Ceilings are reset from measurement, never from a read.

## Editor port rulings (2026-12-09, orchestrator after `coldread-editor-spec.md`, consumers re-checked)

- **Struck, zero consumers in the web app or products:** C# and Mermaid rendering and the thirteen other grammars; `Code` keeps `json` and `plaintext` only (`ops/workspace.tsx:157`, `ops/mount.tsx:143`, `design-system/mount.tsx:358`, `components/failure-note.tsx:35`). The standalone Pages example (`examples/pods/snowdon-circuits/pages/tour/instruments.mjs:167`) reaches Mermaid through kit's `pe.js`; `ub-delete-kit` re-homes or retires that, not the editor.
- **Fix in the port, not carried over:** kit's schema walk stops on a `{type:"null"}` branch of `oneOf [null, $ref]` (`kit/src/components/lang/editor.tsx:216-223`, breaks every catalog `oneOf`), drops `x-options` on array `items`, and prunes no union errors. The port proves itself against real generated catalog schemas, not the kit fixtures.
- **Kept, consumers depend on it:** the blank-text exemption (`ops/form.tsx:97-99`); a JSON highlight style (monochrome JSON is a loss, a few lines); the `pane/ArtifactFrame` seam for `Code`. B4 and F1 disagree on the synthesized path for `additionalProperties`; the port picks the one `ops/form.tsx` consumes and fixes the other row.
- **Ceiling:** 700 stands until the port measures; the cold read expects ~450. The port starts after `write` lands (editor copy is write's `Button`).

## Write spec rulings (2026-12-09, orchestrator after `coldread-write-spec.md`, evidence re-checked; a pivot on the precedent shape)

The write spec was built around one module-scope registry with `press(name, by)` as the single zero-payload door. The cold read showed five defects against the real routes; each was checked (`agent-contracts/src/draft.ts:6-10`, `apps/web/src/work/use-work.ts:88-99`, 19 `pressed=` files, 4 `useReviewedCommand` routes, 10 standalone `OutcomeDetails`). The shape now is:

- **Names are opt-in.** Most controls are local UI: `Button` takes `onPress` with `refusal`, `busy`, `pressed`, `nav` direction and `type="submit"` freely. A `name` (the `--pe.<route>.<verb>` command) is given only to controls the human, the tutorial and Pea share; only named controls enter the registry. `Switch` takes a plain `act(next)` with no name.
- **The registry lives with its owner.** An entry exists while its control is mounted; no keep-alive past unmount, no syncing of two copies (zero callers). Tests drive real clicks; `command` events are the human path only where the platform fires them.
- **`press(name, by, input?)` carries a payload.** Pea's real transport is the host (Work, journal, MCP); `press` is the UI-level seam for the tutorial, tests and a Pea UI press, and it may carry the staged intent the route would build on a human press (`routes/fans.tsx:143`, `takeoffs.tsx:234`, `rooms.tsx:375`, `pods.tsx:603`).
- **Cells hold their own pending.** A `Cell` is pending until the consumer's `commit` promise settles, never until a value differs from base (a normalized-equal commit would wedge). The registry holds no `cell:<id>` entries.
- **Plans render `{ sentence, rows }`.** The consumer's reviewed command supplies the body (`work/reviews.ts`); there is no `Changes` component and no hidden `.apply` button. The plan's visible Apply is a `Button` that may carry `name="<name>.apply"` when a tutorial needs it.
- **Struck, zero consumers or abolished:** `Changes` (row 18); cell `proposal`/`contest` (rows 24, 27; ADR 0030 rule 8), `onLocate`/`missing`/`notSettled`/`damage` cell states (row 25); `OutcomeMark` (row 8); `Chip` `href`/`onPress` (row 31); `Plan.stale` (row 13); `AbortController`/`stop(name)` and `kind="stop"` (rows 6, 9, 14: the person's Stop is the frame's and the host's, not a button kind).
- **Amended, consumers need it today:** `OutcomeLine` takes `busy` and `advisory`; `OutcomeDetails` exports standalone; `Empty` takes a message and a string `exit` (no `clear`); `Cell` takes `format`, live `onDraft`, async `parse`, `onNavigate`; `SwitchRow` takes `says`; `Switcher` options take a hint; `Chip` takes a hint (overlay's) and `dashed`; `useKeys` takes a document scope, `ignoreInputs` and `enabled`.
- **Ceiling:** 700 stands until the build measures; the cold read expects 820–860 after cuts and amendments. Reset from measurement only.
- **`Dialog` names its heading `heading`** (never `title`, so the native-title guard is not dodged with a spread). **Built in overlay's compression round (drive B14):** a dialog's first focus goes to its first control, not the scroller, so the palette's own focus move in `list/` can go.

## Write build, landed (2026-12-09, `8b30fd84b`, 520/520)

- **Shapes as built, which consumers adopt at migration:** `press` resolves `Outcome | null` (null: no line drawn, the plan opened or the host detached); `Act` is `(input, by)`; `useKeys(keys, scope?, { ignoreInputs, enabled })` with the document as the default scope and inputs ignored by default; `OutcomeLine` takes flat `{ kind, text, detail, by }` with `busy` and `advisory` as kinds; `Button` has `nav="back" | "forward" | "out"` instead of a nav kind; an armed plan is `aria-pressed` (ground's selected fill); `Cell` takes `value`, `staged`, `commit(value)` and is a read-only input at rest; a rejected cell write reopens the typed text with the refusal (Escape restores the prior value), amending spec row 26; `Chip` takes its value as children; `Empty` takes `story: "scope" | "filter"` with the message as children.
- **Not built, no rule asked:** the dev check for one name mounted with two acts.
- **Owner question K.** A named button always renders its outcome slot, stretched to the row's end, so a landing outcome never shifts its neighbours (the first drive saw a 90 px push). Cost: anything after a named button in a flex row sits at the far end. Recommended: keep; no layout shift is the harder rule, named buttons go last in a row; the tracer route judges it on a real toolbar.

## List loss audit, rulings (2026-12-09, `audit-list.md`; fix round follows)

- **The address carries `v`.** `Query` is `{ v: number; keywords: string; pills: { field, op, value }[] }`, field for field the agent-contracts `ListSearch`; `EMPTY` and "clear" keep the incoming `v` (a cleared search encoded without `v` decodes as version 0 and is refused). `@pe/ui` still imports nothing from agent-contracts; the shape is the contract.
- **A pill naming a field the collection does not declare is ignored**, never "matches nothing" (the inbox declares no fields and the address may carry a `kind` pill). An unknown `op` on a declared field is a refusal the consumer shows; the collection skips it.
- **Rows have a `sub` line** (spec row 25 amended; 12 list and 5 menu consumers draw two- or three-line rows). The cut-title hint (row 25, L812) is built, not deferred.
- **A head is a row too:** pressing a head with a subject picks it, and search matches a head's own label (the duct-systems tree names runs as heads).
- **Enter on a control inside a row presses the control**, not the row (kit skipped embedded controls; one guard in `keys.ts`).
- **`Menu` takes a collection and a row function like `Palette`** so groups, meta and a current-value mark come from the same row anatomy (net smaller). Conscious drops: tab handling, cursor preview, external input, caller ranking, header/footer.
- **Rows carry `data-subject`** when the input gives a subject, so the Revit element menu anchors to a row again.
- **A palette always shows its search box** (the seven-row rule hides search in menus only). **A table header sorts only a declared field**; an undeclared one draws no arrow.
- **Row 28 un-struck:** the failed-row underline has a consumer (`apps/web/src/pods/run-row.tsx:45`); two CSS lines.
- **For `ub-routes` / `ub-delete-kit`:** the `/families` grids (`families/pivot-grid.tsx:16`, `families/matrix-columns.tsx:14`) import kit's table cell navigation; it needs a home (the app's own helper or list's `keys.ts`) before kit is deleted.
- **Correction to "List spec cuts":** kit had no pill code; striking the pill UI cost nothing, and pill filtering is new behaviour, hence the ignore rule above.
- **Process:** drives are testimony until their results survive the worktree. The list and write drives were lost when their worktrees were cleaned; every drive now writes to the main checkout at `/home/pe/src/Pe.Tools/.artifacts/handoffs/ui-cleanroom-20261209/<family>-drive/`, and the orchestrator copies a worktree's `.artifacts` out before `tools/clean.py`.

## Write loss audit, rulings (2026-12-09, `audit-write.md`; fix round follows)

- **`Button` passes native attributes through** (`commandfor`/`command`, `aria-keyshortcuts`, `aria-expanded`, `data-*`), so a write button can open an overlay popover or dialog; at least 4 triggers and 13 spread sites need it.
- **`Cell.commit` and `Switch.act` return the `Act` result type**, never `unknown`, so a kit-style string refusal fails to compile at migration instead of drawing a blank caution line.
- **Drift returns:** `Cell` takes an optional model value and alarms when Revit's value moved under a staged edit (4 consumer files pass one; no ruling struck it).
- **Stop, undo/redo and "choose write scope" are named commands**, so their presses show busy and land an error line (and Pea can press them).
- **Smaller:** a switch's refusal prints under its row as well as in the hint; refused and error outcomes differ in tone; the commit button's focus ring draws outside its fill and a refused commit button is not blue; rich button faces (thumbnail, key hint, two lines) come through `children`.
- **Paid by deleting zero-consumer props:** `Input.unit`, `Label`, `Chip.label`, the `SwitchRow` alias, `ValueDiff.unit`, the textarea height rule. Write stays at 520.
- **Question K ruled: keep the reserved outcome slot.** Kit's floating receipt would cover the row below under the "outcome stays until the next press" rule; named buttons go last in a row.
- **Control state is ground's:** write's unscoped `[aria-disabled="true"]` rule scopes to `[data-control]` so list options are not greyed by write.
- **Migration note for `ub-routes`:** `StateCell` has no one-to-one replacement; the app writes a small adapter from a cell handle to `value`, `staged`, `locked`, `commit`. The rename table is in `audit-write.md`.
- **Drives:** the write drive was lost with its worktree; the fix round rebuilds W1–W7 into the main checkout.

## Pane build, landed (2026-12-09, `653e7f1bb`, 298; compression round follows, ceiling lowers from its floor)

- **Shapes as built:** `Work` (the root owner context the frame provides) and `FaultReport` export alongside the seven; `Split` has controlled `size`/`onSize`, `folded`/`onFold`, `collapseBelow` per side and `ground`; `Pane` has optional `id`/`title`, `head={false}`, `ground` over page, artifact, recess and desk; B4 stacking is CSS `flex-wrap` + `contain: size`, no `ResizeObserver`; a nested split's floor never widens its parent (rule 18).
- **Not built:** B9 quiet seam chevrons (a `role="separator"` hides child buttons from assistive tech; fold is by drag and Enter on the seam); B16 breadcrumb title (no caller).
- **Proven in the drive (`pane-drive/results.json`, copied to the main checkout):** drag preview without React render, fold at `collapseBelow` with `data-folded` on the wrapper, state kept across fold, body scroll through list's `Scroll` with page scroll 0, busy sweep without layout shift, artifact-in-page planes, keyboard resize on the seam. Not proven: the real frame (`r4.tsx`), a viewport sweep, descendant re-renders during drag.

## Teach build, landed (2026-12-09, `96baad597`, 298; compression round follows, ceiling lowers from its floor)

- **Correction to the orchestrator's T4 brief:** `SelectionBox` and `Select` are Revit's two verbs drawn as the `BX` key and the reticle (spec row 10, ledger 2026-10-21), not a drag box; the glyphs are built and no drag box exists.
- **Shapes as built:** `footnotes(...lines)` numbers subjects by first mention and `SubjectText` takes `{ parts, word, notes? }`; seven gestures (web-kernel declares `scroll` too); the manual is a `popover="manual"` sheet at the right edge opened by id (overlay's `Popover` wants a trigger and an anchor, which a frame-opened sheet has not); the ring on the chosen region is a rendered stylesheet that outlines `[data-teach="<id>"]`, so the sheet writes nothing into the tool; a folded region's lip is its `[data-folded]` wrapper's rect (now confirmed by pane's build).
- **Not built:** words-to-symbols key switch below 700px (ground cleared Tailwind's breakpoints; ~5 CSS lines, owed); pointer-only gestures arrive as a prop keyed by `data-teach` id since nothing declares them yet.
- **Attribute contract (teach reads, the attention owner writes):** `data-subject="<key>"`, `data-reach="selected|hover|cited|lit|landed"`, `data-teach="<id>"` (name from `aria-label`/`aria-labelledby`, purpose from `aria-description`), `data-refusal`, `data-folded`, `aria-keyshortcuts` on named controls.
- **Finding for `ub-frame` / `ub-delete-kit`:** `web-kernel/src/attention.tsx` writes none of these; its state is imported from `@pe/kit/lang/attention`. The attention owner re-homes into web-kernel (160 cap) and writes `data-reach`/`data-subject`; nothing in `@pe/ui` paints until it does.
- **Known gap:** a folded region lists no controls, because `<Activity hidden>` unmounts them from write's registry. Ruling: acceptable; the manual names the region and its lip, and the controls appear when it reopens.

## Editor port, landed (2026-12-09, `378ad7e93`, 444/444; kit was 947 for the same surface)

- **Shapes as built:** `problemsOf` parses with Lezer and needs no editor; an outside `value` change lands as the smallest diff and its own undo step; `Code` and the editor share one token vocabulary mapped to ground inks (`--ink`, `--ink-2`, `--commit`, `--caution`, `--ink-mute`); copy is write's `Button` landing "copied" in its outcome slot; `stringify` tracks ancestors so a shared reference is not called circular. Dropped with the grammars: line numbers, fold gutter, Tab-to-indent, read-only mode, `@tanstack/highlight`, `lucide`.
- **Ajv options live in the editor** with `validateFormats: false` (a base that may leave the repo imports nothing from the host; `@pe/host-contracts` is a dev dependency for the catalog tests only). Spec row B4 amended: an unknown key's path is its own pointer (`/notAField`), what `ops/form.tsx` prints.
- **Four bugs fixed, each with a failing-then-passing test on `revit.catalog.loaded-families`:** the null branch of `oneOf`, `x-options` on array `items`, union error pruning (5+ raw errors become 2), and completions dropped after an auto-closed quote.
- **Migration note for `ub-routes`:** `Code` draws no artifact plane; `ops/mount.tsx`, `ops/workspace.tsx` and `components/failure-note.tsx` wrap it in pane's `ArtifactFrame`.
- **Owner question L.** Each copy button registers `--pe.code.copy.<useId>`, so Pea can discover and press copy buttons. Recommended: keep; a named control is honest and harmless, and names are opt-in elsewhere.
- **Tests read the generated catalog** through `@pe/host-contracts/catalog`; a checkout must have run the catalog generation (the same precondition host-contracts consumers already carry).
- **Pane compressed to 276 (`7f31f9ea1`), ceiling set there.** Drive rows P1–P8 identical (`pane-drive/results-compressed.json`). Ruling on the lip's `[writing-mode:vertical-rl]`: an arbitrary _property_ is fine for geometry Tailwind has no utility for; the guard bites on values in token namespaces (colour, size, opacity, radius, shadow, motion, z), which is row 19's intent.
- **Write fix round landed (`b412c9f28`, 516; ceiling set there; drive W1–W10 in `write-drive/results.json`).** Named commands: `--pe.work.stop`, `--pe.work.undo`, `--pe.work.redo`, `--pe.duct-systems.choose-scope` (a convention until the routes migrate). `Button.onPress` is optional, so a popover trigger needs only `commandfor`; `type` passes through natively.
- **Settled by ground's compression (`88b99da3a`): the 9% alarm fill is the bottom layer of damage's inset `box-shadow`, so it paints above any background, layered or not (a `@layer` order cannot win against unlayered CSS). Residual: a family `box-shadow` in a later layer still replaces all three damage layers; write's framed control is the one case, 2 lines if a damaged framed control appears at the tracer. Original note:** damage fill loses to a family's unlayered background (write's field frame covers it; only the edge and glow show). Ground's damage paint must win the cascade over plane and control fills, likely by declaring the layer order (`@layer base, family, damage`) and families wrapping their CSS in `@layer family`. Judged on a real cell at the tracer; costs ground 1–2 lines, which it finds by folding.
- **List fix round landed (`7cf5f770a`, 577; drive L1–L9 in `list-drive/results.json`).** Rulings confirmed: an unknown `op` on a declared field matches nothing (non-broadening); the cut-title hint is pointer-only via `data-hint` (spreading `useHint` would give titles a tab stop); layout shifts that follow a user's own action (a palette re-centring as it filters, rows moving on fold or search) are acceptable, the zero rule is for hover, focus, open, busy and outcome. **Not proven:** the list's own frame cost under a wheel fling; the rebuilt drive's p95 (33.4 ms) equals a plain scroller's, so it measures the drive's input pacing, not the list. A frame-cost probe is owed at the tracer.
- **Teach compressed to 254 (`923b44a89`), ceiling set there.** Drive results byte-identical (`teach-drive/results-compressed.json`). The region map stays (spec rows 20–21, question A). The ring's inset rule stays in `teach.css` because the guard forbids `outline-` text in TSX.
- **Ground compressed to 238 (`88b99da3a`), ceiling set there.** Compiled-CSS diff shows only the two `:is()` rewrites, the transition longhands and the damage layer move (`ground-drive/diff.txt`); drive passes with the fill now visible over an element's own white background (`248,234,233`). Theme boot: `setTheme` now notifies the same tab with the same `storage` event other tabs get, so any other `storage` listener sees it (filter by key). No token deleted: every `:root` token is public by the spec's table, though `press`, `viz-1…6`, `dash-void` and `motion-release` have no reader inside `@pe/ui` yet (consumers do, or will).
- **Overlay compressed to 238 (`75a70b351`), ceiling set there; dialog first focus built (B14).** `subject.tsx` and `dialog.tsx` folded into `popover.tsx`; drive B1–B13 identical to `results-fix.json` within 1 ms (`overlay-drive/results-compressed.json`). The palette's own focus move is deleted from list (now 575 lines, ceiling set there). UI total 2541.

## Attention owner re-homed (2026-12-09, `07aa89029`, `@pe/web-kernel/attention` at 160/160)

- **The owner writes teach's attributes** through `AttentionScope` (the one writer of `data-reach`; a subject takes `{...useMention()(key)}`). Reach precedence: selected > landed > hover > cited > lit; nothing at rest. `land()` exists with no caller until the frame wires go-to landing (`ub-frame`).
- **Dated exception (closes at `ub-delete-kit`):** `AttentionDocument`, `citation`, `cite`, `citationOwner`, `holdCitation`, `leaveCitation` stay defined in kit and are re-exported by the kernel, because kit's own rows, chips, subject text and panes share the same context and citation timer and kit cannot import the kernel. `sameRef`, `mention`, `useMention` are duplicated in both until then. Kit's `lang.css` gained `[data-reach="lit"]` beside `"reach"` so the live app keeps its paint. `products/ducts/web/src/annotations.tsx` still imports kit's `reachProps` (goes with its route port).
- **Picture adaptors** (`useElementAttention`, `useHoveredIssue`, `useIssueHover`) live in `@pe/web-kernel/scene/attention` (57 lines) and are not the owner; `elementKey`/`elementUniqueId` live in `element-index`. 35 consumer files repointed.
- **Cap:** 160 holds now (`web-kernel/tests/attention-ceiling.test.ts`); the projection after kit deletion is ~166 once the citation definitions move in. Like every ceiling here, it is reset from that measurement, not negotiated now.
- **Repo guard:** `@pe/ui` now depends on host-contracts (editor tests), so its test run takes the repo's isolated home (`tests/isolated-home`), per the test-isolation guard.

## Strangler coexistence (2026-12-09, `ub-tracer`)

Two bases share one app build while routes move, proven by `/settings`, `/` and a kit-drawn `/fans` staying pixel-identical (1280 and 900 px, light and dark) with the second entry loaded (`/home/pe/src/Pe.Tools/.artifacts/handoffs/ui-cleanroom-20261209/tracer-drive/results.json`).

- **Two Tailwind entries, two builds.** `apps/web/src/styles.css` stays kit's. `apps/web/src/ui.css` is `@import "tailwindcss" source(none)` + `@pe/ui/ground.css` + one `@source` per ported file, imported by the ported modules only. Ground's `--*: initial` therefore resets only its own build. One Find is frame-level, so in practice `ui.css` loads on every route; the proof is that kit routes do not change while it does.
- **The app minifies its CSS again** (gap round, 2026-12-09). Overlay's `@container anchored()` flip query became a `toggle`-time `data-flipped` attribute, and its `:interest-source` sweep selector became `[popover=hint]:popover-open` (the test `HintHost` already uses), so lightningcss parses every overlay rule and the build prints no CSS warning. Client CSS: 234,251 → 174,835 bytes.
- **The seam is `ui.css`'s own few rules, both directions, deleted with kit.** Same-named utilities (`border-line*`, `text-ink*`) are emitted by both builds and the second wins, so ground's hairlines dim on kit's dim planes. Ground's global paints yield on kit's DOM where they differ (kit scrollers keep a hidden thumb at rest). Kit's unlayered paints yield on ui's DOM through `revert-layer`, which hands the property back to ui's layers (selection fill, scroll overflow, damage, landing). Pane's sweep (`::before`) stays off kit's work owners, which draw their own (`::after`).
- **Families scope attribute paints to their own DOM** unless ground owns the attribute: write's busy glyph is `[data-control][aria-busy]`, list's landing outline is under `.pe-rows` (0 lines each). Both are correct after kit too.
- **A shared app module moves with its last route.** `apps/web/src/work/sheet.tsx` (kit `StateCell`) serves `/fans`'s Inputs pane and `/settings`, so it stays kit until the routes that share it port together; the `StateCell` adapter lands then (`tracer-gaps.md` #8).

## Tracer landed (2026-12-09, `b84651c38`; gaps in `tracer-gaps.md`, drives in `tracer-drive/`)

- **Two routes run on `@pe/ui` inside the live app:** `/find` (One Find) and most of `/fans`; `/settings`, `/` and a kit-drawn `/fans` stay pixel-identical with the second style entry loaded. The net-delta roots now include `apps/web/src/routes`, `work` and `ui.css` (gap 12) and the baseline was re-measured there.
- **Family gap fix round landed** (rulings below, plus three found by the drives): a dialog opens on its first field, else its first button (B14 amended; the overlay compression's first-control rule had put the frame find's focus on its Copy link button since the `b84651c38` merge). `flip` measures the toggle's own target, because React hands a nested popover's toggle to its parent as well. A flipped tall popover is its own `column-reverse` scroller, so it opens scrolled to the anchor end and scrolls up for the far rows (B11's wheel-down probe reads 0 there by design). List's empty and no-match stories draw under the rows. Residual: `Popover.onToggle` (so `Menu.onClose` and `Cell`'s picker) still hears a nested popover's toggle; no ui menu nests one today.
- **Family gap fix round (small):** list `search` takes `{ label, placeholder }` and a field frame at rest (gaps 3, 4); `Table` takes `empty` (5); `Palette`/`Menu` pass `onClose` (2); `Palette` takes `children` for chrome and renders inline when not given a dialog id (1); `useHint` accepts an empty value (6); pane exports `Loading` (10); write's busy mute scopes to its own controls and switches (13); overlay replaces the `@container anchored()` flip query with a `toggle`-time `data-flipped` attribute so the app's CSS minifies again (11; ~80 KB of shipped CSS).
- **For `ub-frame`:** kit's `WorkRoute` frame (rail, status, verbs, teaching layout), `ReviewedCommandButton` (Write to Revit → write `Button` with a plan), the `StateCell` adapter with `work/sheet.tsx` and the routes that share it (`/settings`, `/rooms`, `/duct-systems`), subject text and mention wiring on ported routes (gap 7, now possible with teach and the kernel's attention), the roster row lighting its element on hover (`useMention`), the sort address carrying every column and direction.
- **Owner question M (`/find` behaviour as built; judge on the live route):** fuzzy ranking replaces kit's `rank()`; no per-group caps (kit showed five per group); a facet is one single-select pill (was multi-select OR); a centred modal instead of kit's top sheet; Escape clears before closing. Recommended: keep all five; they follow the list spec and COHESION.
- **Family gap round landed (`9f83acca1`; every family at its ceiling; app CSS minifies again, 234 KB → 175 KB).** Dialog first focus: first field, else first button. The flip mark compares middles and measures the event's own target. Known: a nested popover's `toggle` still reaches the parent's `onToggle` (no ui menu nests one today). B11 changed: a tall flipped popover opens scrolled to its anchor end. `Palette` children render under the rows.

## Frame landed (2026-12-09, `a38ecf112`; gaps F1–F10 in `tracer-gaps.md`, drive in `frame-drive/`)

- **The frame runs on `@pe/ui`:** the dock is pane's `Split` under the frame's solver (controlled size, fold, floor; pose persists in `pe.frame.pose`), the desk and line pickers are list's `Menu`, the Foldout manual is teach's `Tutorial` on `Alt+/` beside the tool (the tool stays live and clickable; Escape returns focus), `move` is re-derived on view transitions (33 lines + 19 of CSS), `HintHost` sits once at the root. Deleted: kit-based `route/help`, `page-map`, `tutorial-homes` (477 lines); `route/teaching` 55 → 12. Net-delta 51,540 → 51,496. Kit itself lost no lines yet: its teach registry (~768 lines) waits for the last route (F7).
- **Drive:** `/find` 0 px in all four shots; the `/settings` and `/pods` tool sheets 0 px in light and a 1-unit shade on a 7 px edge column in dark (kit's dock seam edge); dock resize by keys and drag, fold below the floor and both across reload; manual opens at the tool's right, choosing a region rings without scroll or fold; One Find by chord navigates; roster hover sets `data-reach="hover"` on the row and the sheet cell through `AttentionScope` (gap 7's hover half). Layout shift 0 across hover, focus, fold, busy.
- **Zero-line family changes:** teach's `Tutorial` takes Escape in the capture phase (the `/fans` stage binds Escape on `<body>`, F9); the kernel's `AttentionScope` gives a subject with no document attribute the scope's document (F5). Ceilings unchanged.
- **Dated exceptions (close at `ub-routes`):** `WorkRoute` keeps kit's `TeachingLayout` type, `SituationBand` and `shell-timeline`; `__root` keeps kit's `WorkOwner`, `PaneFaultProvider`, `WorkContext`, `TooltipProvider`; `t3-embed` keeps kit's `subscribeTheme` until Settings ports.
- **Owed from the frame (judge on the live app):** F1 `Pane` stamps `data-teach`/`aria-description` so ui panes join the manual (+1–2 at pane's ceiling; pay by folding); F2 `Tutorial` grows a `children` slot for the product Reference, Send feedback and Settings help (+2) or those three are dropped on purpose, and the orphaned `tutorial-products.generated.ts` codegen retires; F4 a ground hairline reset for a page nested in the desk plane (2–3); F8 the line and status reading a named command's busy and outcome (~6); F10 a fixed `aspect` on the manual's map svg (0).
- **Intended visible differences:** line words no longer truncate; rail and face doors are ui buttons; the Pea pane sits on the artifact plane with a two-line empty state; the dock's fold chevrons are gone (pane B9, not built); the band's detail summary reads "why".

## Work seam landed (2026-12-09, `86e15d73c`; gaps S1–S9 in `tracer-gaps.md`, drive in `work-drive/`)

- **`/settings` and `/rooms` run on `@pe/ui` end to end.** The Inputs sheet (`work/sheet.tsx`, 443 → 281) draws write's `Cell`, `Switch`, `Switcher`, `Choices` and `Empty` through an 11-line adapter `cellProps(handle, decode)` in `work/cell-handle.ts` (staged and by whom, lock, a commit that decodes, stages or clears and returns the refusal). `ReviewedCommandButton` (`work/command-button.tsx`, 182 → 73) is write's named `Button` with a plan of sentence plus rows; held acts (synchronize, overwrite) return a refused outcome carrying the host's sentence (ADR 0038/0052 kept). `host/field-options.tsx` (118) deleted. Net-delta 51,496 → 51,426 after both halves; kit lost no lines yet.
- **Found and fixed on the way (S4):** since `8405b44d5` every Work-bound reviewed command required `work: { key, revision }` and no route sent it, so Plan failed input validation in kit too. The ui button carries the handle; the four routes still on the old kit button (`work/kit-command.tsx`: pods, duct-systems, takeoffs, families) are not yet checked and port at `ub-routes`.
- **Drive:** on `/settings` Enter and blur commit, busy during the write with one save sent, a refused write reopens the typed text with the reason, Escape restores, a model moved under a staged edit shows the drift ring, fill and "Revit has 0.12"; a switch shows its new value while busy and prints its refusal inside its row. On `/rooms` Partition opens its plan, Apply runs once and "written" lands on the button; synchronize returns held and says so; Write to Revit refused shows its reason on hover and focus. `/pods` 0 px before and after. Layout shift 0 except S3.
- **One family change, 0 counted lines (S1):** a write field's input had a 20ch intrinsic width and the frame no `min-width`, so a cell overflowed any track under ~170 px; now `flex: 1 0 3ch; inline-size: 100%` and the unit truncates. Write stays 516/516. The seam in `ui.css` yields `background-image` too (S2): kit's lang chunk set it to `none` and erased ground's selection fill on `/rooms`.
- **Owed:** S3 `SituationBand`'s verbs wrapper sizes to content, so a held outcome on Write to Revit wraps the timeline (CLS 0.045; ~1 line when the band ports); S5 `/rooms` regions refresh flashes its "Reading the plan" line for ~15 ms (same in kit; ~2 lines). The machine pane is tray-shared and stays kit but for its two switches (S6).
- **Dropped with the port, no replacement (S7, judge on the live route):** the options-domain picker (no binding declares options), the "standing / not offered now" choice row, the plan's before/after cell grid (rows are text), fans' dead `lossesVerb`.
- **Not re-shot after the write field change:** `/fans` and `/find`. `ub-routes` compares against this commit's build.
- **Not done in this slice although the MAP row named it:** the `/design-system` swatch rebuild; it moves to `ub-routes`.

## ub-routes landings (2026-12-09; one line per writer as each merges, gaps in `tracer-gaps.md`, drives in `routes-<name>-drive/`)

- **grids (`775342300`):** `/families`, `/takeoffs`, `/pods` on `@pe/ui`, zero kit imports (attention included). The families pivot grid stays the app's own grid (columns are the data, scrolled both ways, every cell editable) and absorbed kit's cell navigation (arrows, Home/End, Ctrl+Home/End, Enter moves down); takeoffs regions are list's `Table`; pods members and runs are `List`s; all three reviewed commands carry the Work handle (S4 closed for them). Deleted `families/parameter-metadata.tsx` and `patch-overlay.ts`. Net-delta 51,382 → 51,353. Drive: keys land on the expected cells, one write per edit, refusal sends none, Yes/No picker writes, takeoffs sort and filter, the pods plan carries `work {key, revision}` and Apply lands "written"; `/duct-loss` 0 px in all four. Kit's app build does not scan the product packages, so `styles.css` carries one `@source inline` for two classes `/duct-loss` lost when `/pods` left (dies with kit). Dropped, no replacement (judge on the live route): the grid's native-patch overlay, "new" marker and per-family metadata comparison (one summary line remains), the per-cell clear button (typing the model value back clears), the Yes/No chevron, pods' separate Apply/Cancel buttons and status box (now the plan popover). Not shot in dark; not driven: Read families/Stop/Apply, takeoffs adopt, pods open/adopt/save, the JSON editor, split resize. Gaps G1–G7, of which G2 (double frame of a `Cell` inside a grid cell), G3 (a pick cell shows nothing at rest), G4 (list's header chevron does not rotate) and G5 (`Cell` edge arrows let the selection escape) are family questions for a round after the slice.
