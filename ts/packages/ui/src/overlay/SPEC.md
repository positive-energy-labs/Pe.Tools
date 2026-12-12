# overlay — SPEC

Clean-room contract for the `overlay` family of `@pe/ui` (ADR 0069). Written without reading the retired kit.
Inputs: `docs/design/SURFACE-PHILOSOPHY.md`, `house`, `docs/features/design-system/LEDGER.md` (cited as `L<line>`), the consumer census, Modern Web Guidance (MWG), and the precedent sheet. Consumer files opened to understand one behavior each: `products/duct-systems/web/src/screen/bar.tsx` (`usePopoverSide` orders breakdown rows), `apps/web/src/frame/line-scope.tsx` (`activeOverlay()` lets the frame's Escape yield), `apps/web/src/scene/picture/floaters.tsx` (`FloaterSpec` list).
Tags: **[R]** verified from a ruling or philosophy rule · **[P]** verified from a primary platform source (MWG, precedent report) · **[I]** inferred, owed a falsifier.

## Purpose

Everything that floats over the page: a popover tied to a control or a subject, a hover card, a hint, a modal dialog, a floater docked in a pane corner, and the tutorial's one tour step.
The platform does stacking, light dismiss, nesting, Escape, focus return, edge flipping and hover delays; this family adds only names, placement policy, the subject box, and the few rulings the platform does not hold.
Nothing here moves the view, covers its own subject, or opens at the pointer.

## Nouns

- **overlay**: any element this family shows above the page. Popovers, hints, dialogs and the tour step live in the top layer; floaters do not.
- **trigger**: the `<button>` or `<a>` that opens an overlay through `commandfor`/`command` or `interestfor`. One action name for human, tutorial and Pea (ADR 0069 §6).
- **subject**: the thing an overlay is about (a row, a bar, a picture's projected selection). It supplies the overlay's anchor box. Default subject = the trigger.
- **subject frame**: an empty, pointer-transparent box drawn where a subject has no element of its own (a projected 3D selection, an SVG mark). It is an anchor and nothing else.
- **hint**: a short word or phrase on hover/focus (`popover="hint"`). Never a sentence (I6). Never a native `title`.
- **hover card**: a popover that hover opens at 500 ms and a press pins.
- **held popover**: a popover holding typed state; outside clicks do not dismiss it, Escape and Cancel do.
- **floater**: pane-corner furniture (a picture such as the globe, or a legend/keys). It is part of the pane, not an overlay in the top layer.
- **tour step**: the tutorial's card anchored to one target, plus the ring around that target; the app stays live.
- **open slot**: at most one popover or hover card is open per stack; a child may open inside it (I5 extreme, L145).

## Behaviors

| #   | Behavior                                                                                                                                                                                              | Rule / ledger                                                                                                   | Platform mechanism                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Est. lines      |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------- |
| 1   | Popover opens from a trigger, placed by anchor, flips at viewport edges before it shrinks                                                                                                             | I5; L99 "hints flip before shrinking below min-content" [R]                                                     | `commandfor` + `command="toggle-popover"` on trigger, `popover="auto"` rendered inline after it; `inset:auto; margin:0; position-area; position-try-fallbacks: flip-block, flip-inline, flip-block flip-inline`; `min-inline-size: min-content` [P]                                                                                                                                                                                                                                            | 25 TS + 8 CSS   |
| 2   | Nested: a child keeps its parent open, a sibling closes a sibling, outside click closes the stack, Escape closes the topmost and returns focus                                                        | I5 "one overlay open at a time"; L145 one open slot [R]                                                         | WHATWG topmost-popover-ancestor algorithm, free only when rendered inline (no portals) [P]                                                                                                                                                                                                                                                                                                                                                                                                     | 0               |
| 3   | No placement props. A popover from a control opens below it (`block-end span-inline-end`); one about a subject opens beside it (`inline-end span-block-end`), away from the field you look at         | I5; L145 "public `SubjectPopoverContent` omits `side` and `align`" [R]                                          | Placement chosen by anchor kind inside the component; two CSS classes [I]                                                                                                                                                                                                                                                                                                                                                                                                                      | 4 CSS           |
| 4   | The subject owns the overlay's box: a row, bar or picture selection supplies the anchor; a popover never opens at the pointer                                                                         | I4 "never a popover at the pointer"; I5; L145, L114, L149 "overlays open away without a call-site override" [R] | `<Subject>` sets `anchor-name: --pe-s-<id>` on its element and provides the name by context; popovers inside set `position-anchor` to it (explicit beats implicit). Picture panes draw a `<SubjectFrame box>` (absolute, `pointer-events:none`) from their projection [I]                                                                                                                                                                                                                      | 15 TS           |
| 5   | Nearest row faces the anchor: when a popover flips, its row order reverses so the closest row still faces the subject                                                                                 | I5 "its nearest row faces its anchor"; L145 `facing`; replaces `usePopoverSide` (bar.tsx) [R]                   | Amended 2026-12-09 (gap round; lightningcss cannot parse `@container anchored()`): on `toggle` to open, the popover wears `data-flipped` when its middle sits above its source's, and `data-flipped:flex-col-reverse` reverses the popover's own column. A flipped tall popover therefore opens scrolled to its anchor end [P]                                                                                                                                                                 | 6 CSS           |
| 6   | Opening anything moves no focus, scroll, camera or layout                                                                                                                                             | N1; L3; checklist 2, 21 [R]                                                                                     | Top layer takes no layout; commandfor open does not focus; any focus we call uses `preventScroll` (L149) [P]                                                                                                                                                                                                                                                                                                                                                                                   | 0               |
| 7   | Held popover: outside click does not dismiss; Escape and Cancel do                                                                                                                                    | L602, L638 (feedback note lost on outside click) [R]                                                            | `popover="manual"` + one `keydown` Escape listener on the element; Cancel is `command="hide-popover"` [P]                                                                                                                                                                                                                                                                                                                                                                                      | 6 TS            |
| 8   | Hover card: hover/focus opens at 500 ms, closes 200 ms after leaving; the pointer can travel into it; a press keeps it open, a second press closes                                                    | L211 "500 ms preview opening and 200 ms closing"; L183 press-pins; L219 500 ms departure grace [R]              | Same auto popover with `interestfor` on the trigger, `interest-delay: 500ms 200ms`; trigger `command="show-popover"`; press sets `data-pinned`, `loseinterest` is cancelled while pinned, second press `hidePopover()` [I: `interestfor` on an `auto` target, cancelable `loseinterest`]                                                                                                                                                                                                       | 12 TS + 2 CSS   |
| 9   | Hint: hover/focus opens at 350 ms, closes at 200 ms; hoverable; Escape dismisses; opening one hint closes other hints but never an open popover; a sweep across a toolbar shows the next hint at once | L211 "350 ms hints … 200 ms closing"; N7; WCAG 1.4.13 [R]                                                       | `interestfor` + `popover="hint"`, `interest-delay: 350ms 200ms`; skip-delay via `.pe-hints:has([interestfor]:interest-source) [interestfor]{interest-delay-start:0s}`; ARIA per MWG (`role="tooltip"` + `aria-describedby` unless the hint repeats the name) [P]                                                                                                                                                                                                                               | 12 TS + 6 CSS   |
| 10  | Hint on a footnote inside a hover card keeps the card open; a nested hint opens clear of the whole parent box                                                                                         | L98 "nested hints clear the whole parent box"; L99 "tooltip footnotes keep their containing evidence open" [R]  | Rendered inline, the hint is a DOM descendant of the card, so the card keeps interest and the hint stack nests natively [P]; nested hint anchors to the parent overlay's `anchor-name` with `position-area: inline-end` via an `OverlayContext` [I]                                                                                                                                                                                                                                            | 4 TS            |
| 11  | After a press, hints wait until the pointer really moves; a layout-only mousemove does not count                                                                                                      | L184 (red test without the rule) [R]                                                                            | One document listener pair: `pointerdown` sets a still flag, `pointermove` with non-zero `movementX/Y` or any `keydown` clears it; a capturing `interest` listener calls `preventDefault()` while still [I: `interest` cancelable]                                                                                                                                                                                                                                                             | 8 TS            |
| 12  | Hints on SVG marks and on any element that cannot carry `interestfor` (cells, spans, `<g>`)                                                                                                           | L133, L145 "SVG marks use … a short word instead of a native title"; L127 [R]                                   | One app-level `<HintHost>` (mounted once by the frame, not a portal): a single `popover="hint"` and a `SubjectFrame` set to the mark's `getBoundingClientRect()` at open; JS timers read the same 350/200 constants; `showPopover({source})` [I]                                                                                                                                                                                                                                               | 25 TS           |
| 13  | Refused (disabled) buttons still show their hint                                                                                                                                                      | house 3; L274 "`Button` has no `disabled` prop" [R]                                                             | Refusal is `aria-disabled` on a real `<button>` (write family), so `interestfor` still fires [I: depends on `write/`]                                                                                                                                                                                                                                                                                                                                                                          | 0               |
| 14  | No native `title` hints anywhere; `aria-label` and iframe titles stay                                                                                                                                 | L211 "native-title guard holds hints at zero"; L133; L728 (`title=` as prose rejected) [R]                      | Mechanical guard (Falsifier F7)                                                                                                                                                                                                                                                                                                                                                                                                                                                                | 0 (test)        |
| 15  | Modal dialog: blocks the page, traps focus, Escape closes, focus returns; light dismiss only when asked; wide rows truncate, never scroll sideways                                                    | L186 `grid-cols-[minmax(0,1fr)]` [R]; MWG dialog Rule 1 [P]                                                     | `<dialog closedby>` opened by `command="show-modal"` or `getElementById(id)?.showModal()`; before opening, focus steps to the nearest trigger the modal does not close (F); title is an `h1` with `aria-labelledby`; `overscroll-behavior: contain` on `dialog:modal` and `::backdrop`; content grid `minmax(0,1fr)` [P]                                                                                                                                                                       | 22 TS + 8 CSS   |
| 16  | A dialog never lives inside a popover; opening it closes open popovers first                                                                                                                          | Precedent sharp edge `whatwg/html#9998` [P]                                                                     | `showModal()` hides the popover stack natively when the dialog is outside it; a dev-only assertion throws if `dialogEl.closest('[popover]')` [I]                                                                                                                                                                                                                                                                                                                                               | 2 TS            |
| 17  | Popover inside a dialog works (pickers in the palette)                                                                                                                                                | MAP: palette is the list in a native dialog [R]                                                                 | Inline DOM descendant of the dialog stays interactive [P]                                                                                                                                                                                                                                                                                                                                                                                                                                      | 0               |
| 18  | Escape layers: the innermost owner wins; the frame's own Escape yields while any popover or modal is open                                                                                             | L145 "Escape stays inside that slot (or its active editor)"; `activeOverlay()` (line-scope.tsx); L916 [R]       | Native close request runs after keydown; an inner component that consumes Escape calls `preventDefault()`; export `overlayOpen()` from `layers.ts`, the one stack over both drawers: platform `:popover-open:not([popover=manual],[popover=hint])` and `dialog:modal`, plus `@ui-sdk` layers that `@pe/ui/tactile` stamps `data-tactile-layer`; when a platform overlay opened above an SDK layer, `layers.ts` gives it the Escape the SDK would take [P: real-Chromium probe, w1a 2026-12-12] | 3 TS            |
| 19  | Shared open/close motion: fade + small scale, exit animates out of the top layer, reduced motion keeps a short fade; dark lifts through `--shadow-float`; overlay corners are `--radius`              | MWG animate-to-from-top-layer [P]; L818, L624 [R]                                                               | `@starting-style`, `transition-property: opacity, scale, display, overlay`, separate `transition-behavior: allow-discrete`; tokens from `ground/`                                                                                                                                                                                                                                                                                                                                              | 22 CSS (see Q2) |
| 20  | Floater sits in its pane corner (`tl`,`tr`,`bl`,`br`); may overlap a neighbouring pane, never its own subject                                                                                         | L2; L124 "corner furniture uses Floater"; L24(3) picture band [R]                                               | `position: absolute` in the pane field (not top layer, so it stays under every popover and hides with a hidden pane); corner via one `data-corner` rule [I]                                                                                                                                                                                                                                                                                                                                    | 6 TS + 8 CSS    |
| 21  | Pictures resize, legends and keys do not; one grip at the corner diagonally opposite the anchored corner, facing the pane interior; panes have no corner grips                                        | L87, L97 [R]                                                                                                    | Grip `<span>` with pointer capture writes `--w/--h`; sign of dx/dy from the corner [P]                                                                                                                                                                                                                                                                                                                                                                                                         | 18 TS + 4 CSS   |
| 22  | Chosen floater size persists per route/pane/floater; CSS fits it to the field without overwriting the choice                                                                                          | L97 [R]; L2 "resizable to certain responsive caps" [R]                                                          | `inline-size: clamp(var(--min), var(--w), 100cqi - 2*var(--gutter))`; `localStorage` under the caller's key on release, read/write in try/catch [I]                                                                                                                                                                                                                                                                                                                                            | 6 TS + 2 CSS    |
| 23  | Floater folds by field size into a small labelled button in the same corner; pressing it shows the body as a popover                                                                                  | L111 "Floater folds by field container size"; L99; L2 "the min … is our version of hiding" [R]                  | Body is always `popover="auto"`; above the fold threshold author CSS shows it in flow (`:not(:popover-open){display:block}`), below it `@container field (…)` hides body and shows the fold button whose `commandfor` opens the same element in the top layer; zero JS [I]                                                                                                                                                                                                                     | 2 TS + 8 CSS    |
| 24  | Tour step: one card anchored beside a target with a ring around it; the app stays interactive; hides while its target is scrolled away                                                                | Brief; MWG persistent-app-tours [P]; L38 tutorial composes with panes [R]                                       | `<dialog popover="manual">` + a `pointer-events:none` ring `popover="manual"`, both `position-anchor: --pe-tour`; the target gets `anchor-name: --pe-tour` while active; `inset: anchor(top) anchor(right) anchor(bottom) anchor(left)` for the ring; `position-visibility: anchor-visible`; no `inert` [P]                                                                                                                                                                                    | 28 TS + 8 CSS   |
| 25  | Starting a tour (a named move, Alt+/) moves focus into the step without scrolling; closing returns focus to the target                                                                                | N1 (named move); L149 focus never scrolls [R]; MWG [P]                                                          | `card.querySelector('button')?.focus({preventScroll:true})` on open; `target.focus({preventScroll:true})` on close                                                                                                                                                                                                                                                                                                                                                                             | 3 TS            |

Behavior total ≈ **190 TS + 94 CSS ≈ 284** with motion here, **≈ 262** if motion lives in `ground/` (Q2).

## Public surface

```ts
type Trigger = { commandfor: string; command: string; interestfor?: string };

/** Click popover (auto). `hover` adds the 500/200 ms hover card with press-to-pin. `held` = manual + Escape. */
export function Popover(p: {
  label: string; // accessible name of the popover
  trigger: (t: Trigger) => ReactNode; // render your Button with these props
  hover?: boolean;
  held?: boolean;
  onToggle?: (open: boolean) => void;
  children: ReactNode;
}): ReactNode; // its children are a column that reverses when it opens flipped (`data-flipped`, #5)

/** The thing overlays inside it are about. Wraps exactly one element; overlays opened within anchor to it. */
export function Subject(p: { children: ReactElement }): ReactNode;
/** An anchor-only box for subjects without an element (picture selection). Coordinates in the field's px. */
export function SubjectFrame(p: {
  box: { x: number; y: number; w: number; h: number } | null;
  children?: ReactNode;
}): ReactNode;

/** Hint on a <button>/<a> (native) — a short word, never a sentence. */
export function Hint(p: {
  text: string;
  trigger: (t: { interestfor: string }) => ReactNode;
}): ReactNode;
/** Hint on anything else (SVG mark, cell): returns props to spread on that element. Needs <HintHost/> once per app. */
/** No text (`""`, null, undefined) returns `{}`: no hint, no tab stop. */
export function useHint(
  text?: string | null,
): { "data-hint": string; "aria-description": string; tabIndex: 0 } | {};
export function HintHost(): ReactNode;

export function Dialog(p: {
  id: string; // so any button can `commandfor={id} command="show-modal"`
  title: string;
  open?: boolean; // controlled opening for hotkeys; else command-driven
  dismiss?: "any" | "closerequest" | "none"; // maps to closedby; default "closerequest"
  onClose?: (returnValue: string) => void;
  children: ReactNode;
}): ReactNode; // opens on its first field, else its first button (B14)

export function Floater(p: {
  corner: "tl" | "tr" | "bl" | "br";
  label: string; // fold button word and accessible name
  resize?: { key: string; min: [number, number]; max: [number, number] }; // absent = fixed (legends, keys)
  children: ReactNode;
}): ReactNode;

export function TourStep(p: {
  target: Element | null; // teach/ resolves the step's target
  title: string;
  onNext?: () => void;
  onClose: () => void;
  children: ReactNode;
}): ReactNode;

export function overlayOpen(): boolean;
```

Not exported: placement, side, align, z-index, portal, provider, overlay stack. the retired kit names `PopoverTrigger`, `PopoverContent`, `SubjectPopoverContent`, `PopoverTitle`, `TooltipProvider`, `TooltipHint`, `SvgTip`, `usePopoverSide`, `activeOverlay`, `PaneOverlay`, `FloaterSpec` map onto `Popover`/`Subject`, `Hint`/`useHint`, CSS `facing`, `overlayOpen`, `Floater` respectively.

## Falsifiers

Unit (jsdom, vite-plus test). jsdom has no top layer, anchor positioning or interest invokers, so these prove wiring only:

- **U1** `Popover` renders `[popover=auto]` as the trigger's next sibling (inline, no portal) with matching `commandfor`; `held` renders `popover=manual`. Proves #1, #2 preconditions, #7.
- **U2** `Subject` puts one `anchor-name` on its child and a popover inside it carries the same `position-anchor`. Proves #4 wiring.
- **U3** still-pointer rule: dispatch `pointerdown`, then `pointermove` with `movementX=0`, then an `interest` event → `defaultPrevented`; after a moving `pointermove` → not prevented. Proves #11 logic (not that Chromium honors it).
- **U4** dev assertion throws when a `Dialog` renders inside a `[popover]`. Proves #16 guard.
- **U5** `Floater` grip sits at the corner opposite `corner` for all four; no grip without `resize`; a stored size is read back under `key`, and a throwing `localStorage` renders the default. Proves #21, #22.
- **U6** `overlayOpen()` false with only a manual floater-style popover open; true with an auto popover, a modal or a tactile layer; Escape with a platform popover open inside a tactile popover closes the platform one first. Proves #18 predicate.

Mechanical:

- **F7** repo guard (in `@pe/ui` tests, scanning `ts/apps/web/src` and `ts/products/*/web`): zero JSX `title=` on non-iframe elements and zero SVG `<title>`. Proves #14.

Real browser drive (Chrome 159 test browser, then one WebView2 158 spot check): page `/design-system/overlay` in the checkout web app, laid out as a 1280×800 viewport with:
(a) a toolbar of five icon buttons with hints, one `aria-disabled`; (b) a list pane whose rows are `Subject`s, each with a popover containing a child popover and a "Delete…" button that `commandfor`s a `Dialog` declared outside the popover; (c) a bar row near the bottom edge with a subject popover of three rows; (d) a hover-card link containing a footnote hint; (e) an SVG with three marks using `useHint`; (f) a picture pane at `transform: translateZ(0)` + `overflow: hidden` holding a resizable `br` floater and a fixed `tl` legend, and a `SubjectFrame` set to a fixed box; (g) a held popover with a text field; (h) a `TourStep` targeting a row inside a scroll container.
Each check reads geometry with `getBoundingClientRect`, `document.activeElement`, scroll offsets and a `layout-shift` PerformanceObserver:

- **B1 timing**: hover a hint trigger; hint not open at 300 ms, open by 400 ms; leave, still open at 150 ms, closed by 260 ms. Sweep to the next toolbar button: open under 50 ms. Hover card: open by 550 ms, not at 450 ms. Proves #8, #9.
- **B2 nesting**: open row popover, then its child: both open; open a sibling row's popover: the first stack closes; Escape closes only the topmost and focus returns to its trigger. Proves #2.
- **B3 dialog inside popover (sharp edge)**: from the open child popover press "Delete…": popovers close, the dialog is visible and focused, and `document.elementFromPoint` on the dialog's button hits it (page is not inert-with-nothing). Escape closes and focus returns. Proves #16, #15.
- **B4 ancestor transform/overflow (sharp edge)**: a popover opened from inside the transformed, clipped picture pane renders fully outside the pane rect; the floater stays inside the pane rect and under the popover (`elementFromPoint` at the overlap hits the popover). Proves #1 top-layer escape and #20.
- **B5 flip and facing**: the bottom bar's popover opens above; its nearest row (`rows[last]` by DOM) is the row closest to the bar by rect. Proves #1, #5.
- **B6 subject not pointer**: click a row at three different x positions: the popover's rect is identical each time and beside the row, with zero overlap with the row and the picture's `SubjectFrame`. Proves #3, #4 (checklist 16, 17).
- **B7 hint rules**: the `aria-disabled` button shows its hint (#13); press a toolbar button without moving: no hint opens over 1 s; move 1 px: it opens (#11); footnote hint inside the hover card keeps the card open and lies outside the card rect (#10); SVG mark hints open beside the mark, not at the pointer (#12).
- **B8 stillness**: across every open/close above, `scrollY`, every scroll container's `scrollTop` and the CLS total stay unchanged (#6). The held popover survives an outside click and closes on Escape with its text intact on reopen (#7).
- **B9 floater**: drag the `br` floater's `tl` grip outward 80 px: size grows, persists after reload; shrink the window until the field crosses the fold threshold: the floater becomes its labelled button in the same corner, pressing it shows the body as a popover; the legend never shows a grip (#21–#23).
- **B10 focusgroup placement (sharp edge, owned jointly with `list/`)**: a menu face in a `Popover` with `focusgroup` on an inner child: ArrowDown moves focus; the same attribute on the `[popover]` element itself does not. Records that `Popover` must never put `focusgroup` on its root.
- **B11 tour**: the step and ring align with the target (ring rect equals target rect ± 1 px); the rest of the page is clickable; scrolling the target out of its container hides both; Next moves focus without scrolling.

Not proven by any of the above: screen reader output (NVDA/JAWS), touch long-press, high-contrast mode.

## Budget versus ceiling

| Part                                                 |     Lines |
| ---------------------------------------------------- | --------: |
| `Popover` + hover pin + held + `OverlayContext`      |        47 |
| `Subject`, `SubjectFrame`                            |        15 |
| `Hint`, still rule, `useHint`/`HintHost`             |        49 |
| `Dialog` + assertion                                 |        24 |
| `Floater` (corner, grip, persist, fold)              |        32 |
| `TourStep`                                           |        31 |
| `overlayOpen`                                        |         3 |
| CSS: placement, facing, hints, dialog, floater, tour |        72 |
| **Subtotal**                                         | **≈ 273** |
| Motion CSS if it stays here (Q2)                     | +22 → 295 |

Ceiling 300. Target ≤ 275 with motion in `ground/`. If the browser drive refutes an [I] mechanism, the likely costs are: #8 pin without cancelable `loseinterest` (+10), #23 fold needing a ResizeObserver (+10), #18 needing an Escape stack (+15). Over 300 means stop and ask, not raise.

## Dropped on purpose

- **Overlay stack, `PopoverBoundary`, portals, `TooltipProvider`**: the top layer and the nesting algorithm do this when rendered inline (precedent finding 2).
- **Hover-travel hulls and safe polygons for popovers and hints**: native `interestfor` keeps interest while the pointer is over the target and the 200 ms end delay covers travel; the old hull existed to bridge portal transitions that no longer exist (L98). The submenu safe triangle belongs to `list/` menus.
- **`side`/`align`/offset props**: the subject decides (L145).
- **Pointer-anchored popovers**: I4. A context menu anchors to the right-clicked subject (see Q4).
- **`usePopoverSide`**: replaced by a `toggle`-time `data-flipped` check (#5; first an anchored container query, which lightningcss cannot parse).
- **`PopoverTitle`, `DialogHeader`, `DialogTitle`**: a `heading` prop renders the one heading (named so the native-title guard never needs dodging).
- **Fixed, field-bounded portal for folded floaters** (L99): the folded body opens as an inline popover bounded by the viewport instead of the field. Q5.
- **Floater dragging along its edge** (L2 "draggable along the edge they're on"): never built per the ledger; ~12 lines if wanted. Q3.
- **Closed-tooltip deferred mounting** (L48): a closed `[popover]` is `display:none` and costs no layout; heavy hover-card bodies can mount on `toggle` inside the consumer.
- **`content-visibility`, `ResizeObserver` loops, JS geometry for placement**.

## Open questions for the owner

1. **Where do dialogs live?** Inline rendering plus `whatwg/html#9998` means a dialog cannot sit inside a popover's DOM. Recommend: dialogs are declared at pane or route level and opened by `commandfor` id from anywhere (one action name for Pea too); a dev assertion catches violations. Alternative: allow dialogs, and only dialogs, to render at the document root. Inspect: B3.
2. **Who owns the shared motion CSS?** `ui/AGENTS.md` lists "top-layer motion CSS" under `ground/`; this brief gives it to `overlay/`. Recommend `ground/` (it also styles the palette dialog and menus), keeping overlay ≈ 273.
3. **Keep "floaters drag along their edge"?** L2 says yes in doctrine; the ledger never shows it built. Recommend: drop until a route asks (M1).
4. **Context menu at the pointer.** I4 forbids popovers at the pointer; the precedent's context menu anchors at `clientX/Y`. Recommend: anchor the context menu to the right-clicked subject's box (`Subject`), placed beside it. `list/` must agree.
5. **Folded floater bounded by the viewport, not the field** (L99 said field-bounded). Recommend accept; a picture rarely sits where the viewport bound matters.
6. **Hints as a `Button` prop?** 26 consumers call `TooltipHint`. Recommend `write/`'s `Button` takes `hint?: string` and composes `Hint`, so call sites never wire `interestfor`.
7. **Tour focus.** MWG wants focus moved into each step; N1 says only a named move changes focus. Recommend: Alt+/ and Next are named moves, so focus moves without scroll; a tour that opens itself never takes focus.
8. **Ring ownership.** `teach/` owns the attention ring. Recommend the tour ring _is_ `teach/`'s ring drawn on `--pe-tour` if that ring is an anchored top-layer box; otherwise the 8 ring lines stay here. Cohesion pass decides.
