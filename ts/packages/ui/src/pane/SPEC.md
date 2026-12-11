# pane — SPEC

Clean-room contract for `@pe/ui/pane` (ADR 0069). Written without reading the retired kit. Inputs: `docs/design/SURFACE-PHILOSOPHY.md` (cited `SP:<rule>`), `house`, `docs/features/design-system/LEDGER.md` (cited `L:<line>`), the consumer census, the precedent sheet, Modern Web Guidance (`css-layout`, `size-aware-styling`, `responsive-design`). Tags: **[R]** verified from a ruling, **[I]** inferred by this writer.
Consumer files opened to understand behavior, by name: `apps/web/src/scene/stage-controller.ts` (what `PANE_OBSTACLES` feeds), `scene/picture/picture.tsx` (what `PaneOverlay` holds), `route/plain-route.tsx`, `routes/duct-systems.tsx` (split nesting and sizes), `ops/views/detail/sheets.tsx`, `design-system/mount.tsx` (Section, Provenance, ArtifactFrame use).

## Purpose

Lay out every route as one closed grammar, `Surface → Split → Pane → artifact` (L:646), so a route cannot draw its own workspace.
Hold sizes in px with per-side floors; fold supports to named lips instead of hiding, stacking or covering (SP:L2, SP:Shell, L:73).
Give each pane one fixed head, one scroll track, one busy mark and one failure slot, so a screenshot reads where you are and what is working (SP:I4, SP:N6).

## Nouns

- **Surface**: the route viewport. Owns the 8 px perimeter and the recessed ground the gutters show (L:646). Has no head of its own: two chrome layers only, topbar then pane rails (L:26, ADR 0035). A work owner.
- **Split**: a binary division of a box into `start` and `end` along `row` or `column`, separated by an 8 px recessed gutter (L:646, L:274). One side is _sized_ (preferred px, optional max); the other takes the rest. Splits nest by putting a Split in a side.
- **floor**: the smallest size a side may take. Default 220 px on a row split, 80 px on a column split, per side; a route declares one only where it differs (L:644).
- **seam**: the gutter between the sides. It is the drag handle and always shows quiet chevrons that fold an adjacent foldable side (SP:Shell, L:75).
- **lip**: what a folded side becomes: a strip one rail thick at the edge it left, with the sheet's border, its chevron and its name on one axis. Pressing the lip reopens the side (SP:Shell, L:702, L:704).
- **Pane**: a sheet with a **rail** (the one head band, L:647) and a **body**. A work owner, a suspense boundary and a fault boundary (L:647, L:630).
- **rail**: one row: title (or crumb) with its help hint, tabs, meta, modes, grouped actions (L:94, L:31, L:668, SP:I4). There is no second strip row (L:26).
- **body**: the scroll owner of the pane, 8 px inset or `flush` (L:646, L:623, L:24 item 5).
- **band**: a reserved row at the top or bottom of a pane body for furniture that must not cover the subject (L:24 item 3, L:921).
- **artifact frame**: a frame for a large interactive chunk on the artifact ground, with an always-on hairline (L:623, L:659, L:150).
- **section / provenance**: a labelled group inside a body with facts aside; a quiet line that says where the numbers came from (house rule 8, consumer census the retired kit section module).

## Behaviors

| #   | Behavior                                                                                                                                                                                                              | Rule                                                | Mechanism                                                                                                                                                                                                                                                |     Lines |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------: |
| B1  | Closed grammar: only Surface, Split, Pane compose a workspace; Pane takes no layout props                                                                                                                             | L:646, SP:P1, L:243 owner 2026-10-26 [R]            | Split sides accept `ReactNode`; no `className`/`style` on Surface, Split or Pane                                                                                                                                                                         |         0 |
| B2  | 8 px perimeter, 8 px recessed gutters, 8 px body inset, all from `--gutter`                                                                                                                                           | L:646, L:274, L:623 [R]                             | `p-(--gutter)` on Surface, `gap-(--gutter)` on Split, `p-(--gutter)` on body unless `flush`                                                                                                                                                              |         4 |
| B3  | Floors 220 px (row) / 80 px (column) per side, overridable per side                                                                                                                                                   | L:644 [R]                                           | sized side `flex: 0 0 clamp(floorA, var(--pane-size), 100% - floorB - gutter)`; other side `flex: 1; min-size: floorB`                                                                                                                                   |         6 |
| B4  | A side that cannot hold its floor stacks (no foldable side)                                                                                                                                                           | L:644 [R]                                           | one `ResizeObserver` per Split writes `data-narrow` on the DOM directly (no React render) when `box < floorA + floorB + gutter`; CSS flips a narrow row split to column; zero-size entries are ignored so a hidden split keeps its last geometry (SP:N6) |        10 |
| B5  | Narrow width with foldable sides: never stack; the last-focused or last-expanded side stays open, the other folds to its lip; expanding a lip folds its sibling                                                       | L:73, L:150 [R]; reconciliation with B4 [I]         | `focusin` on each side records `last`; when `narrow` and a side is foldable, React state shows only `last` (or the non-foldable side)                                                                                                                    |        14 |
| B6  | Drag the seam to resize; preview without re-rendering, commit at release                                                                                                                                              | L:96, L:91 [R]                                      | `setPointerCapture`; read the box once at `pointerdown`; write `--pane-size` in one rAF per move; `setState` + persist on `pointerup`; `@property --pane-size { inherits: false }` so descendants never restyle (L:91)                                   |        22 |
| B7  | Dragging past the floor folds to the lip; there is no hide button                                                                                                                                                     | L:75 [R]                                            | on release, `size < floor - rail` and side foldable → fold                                                                                                                                                                                               |         3 |
| B8  | Seam keyboard: focusable `role="separator"`, arrows move 8 px, Home/End go to floor/max, Enter folds/unfolds; the 2 px inset focus ring rings it                                                                      | L:77, L:86 [R ring]; keys [I]                       | `aria-valuenow/min/max`, `onKeyDown`                                                                                                                                                                                                                     |         8 |
| B9  | Seam always shows quiet chevrons for each foldable neighbour                                                                                                                                                          | SP:Shell [R]                                        | two `<button>`s in the seam, icon only, named by `aria-label`                                                                                                                                                                                            |         5 |
| B10 | Lip: rail-thick strip at the edge it left, border, chevron and name on one axis; press reopens at the prior size                                                                                                      | SP:Shell, L:702 [R]                                 | `<button>` with `writing-mode: vertical-rl` on row splits; seam is not rendered while a side is folded, so nothing hangs into the gutter (L:1010)                                                                                                        |         8 |
| B11 | Folded bodies keep local state; effects pause; reveal admits current props                                                                                                                                            | L:48, L:73 [R]                                      | folded side renders `<Activity mode="hidden">` around the side's content and shows the lip beside it                                                                                                                                                     |         3 |
| B12 | Preferred size survives narrowing: widening restores it                                                                                                                                                               | L:66 [R]                                            | clamp in CSS never writes back to `--pane-size`                                                                                                                                                                                                          |         0 |
| B13 | Size and fold persist per split id                                                                                                                                                                                    | L:52, L:97 (pattern) [R]; storage [I]               | `localStorage["pe.split.<id>"]`, read lazily, every access in `try/catch`, guarded `typeof window` (prerender)                                                                                                                                           |         6 |
| B14 | Rail is one row of control height; title, crumb, tabs, meta, modes, grouped actions                                                                                                                                   | L:647, L:50, L:94, SP:I4, L:26 [R]                  | flex row, `block-size: var(--rail-h)` (token from `ground/`)                                                                                                                                                                                             |        14 |
| B15 | Rail spends meta and control space before identity; the title keeps a 12ch floor; words shed whole                                                                                                                    | L:150, L:18, L:20, SP:L3 [R]                        | title `flex: 1 1 auto; min-inline-size: 12ch`; meta/modes `flex-shrink: 1000`; `container-type: inline-size` on the rail drops action labels to icons under a container query                                                                            |         6 |
| B16 | Crumb: scope › subject › selection in the title                                                                                                                                                                       | SP:I4, L:113 [R]                                    | `title: string \| readonly string[]` joined by a chevron glyph, last segment strong                                                                                                                                                                      |         3 |
| B17 | Help is the title's own hint, never a floating "?"                                                                                                                                                                    | L:31 [R]                                            | title is the `interestfor` source of the overlay family's hint; pane passes text only                                                                                                                                                                    |         2 |
| B18 | Tabs in the rail with an active mark; arrow keys move                                                                                                                                                                 | L:94, SP:I4 [R]; `focusgroup` [I]                   | `role="tablist" focusgroup`, `aria-selected`, controlled `value`                                                                                                                                                                                         |         8 |
| B19 | Meta is a short machine fact, truncated; full text on reach, never a native `title`                                                                                                                                   | L:668 (meta), ADR 0069 (no native titles) [R]       | ellipsis span; overlay hint for full text                                                                                                                                                                                                                |         2 |
| B20 | Focus outline: the active pane shows a thin outline in the gutter on every edge, stronger with help open; it marks scope, not control focus                                                                           | L:647, L:86 [R]                                     | `:focus-within { outline: 1px solid var(--pe-line-2); outline-offset: calc(var(--gutter) / 2) }`; `:root[data-help]` raises it to ink                                                                                                                    |         4 |
| B21 | Busy comes free: `useBusy` registers with the nearest owner (Pane, else Surface); the owner sets `data-working`, `aria-busy`, `data-work` and sweeps its top edge; only the outermost busy owner below the root draws | L:105 (supersedes L:104 chip) [R]                   | context with a counter; `[data-working]::before` sweep; `[data-working] [data-working]::before { display: none }`                                                                                                                                        |        16 |
| B22 | Loading never blanks: a pane that suspends keeps its rail and shows explicit loading in a stable shell                                                                                                                | SP:N6, L:649, L:647 [R]                             | `<Suspense>` around the body; fallback is an empty body with `aria-busy` that registers work                                                                                                                                                             |         4 |
| B23 | Fault: a body that throws shows its reason and a retry in the pane's own failure slot, wears caution (never alarm), and reports once                                                                                  | L:25, L:24 item 3, L:647 (`boundaryKey`), SP:N6 [R] | one class error boundary (React 19 still needs one); reset on retry or when `id` changes; reporter from a context the root provides                                                                                                                      |        16 |
| B24 | One scroll track per pane: the body owns it; inner lists grow to content and read the body as their scroller                                                                                                          | L:24 item 5, L:81, L:921 [R]                        | `scroll="auto"` renders the body as the `list/` family's scroll root; `scroll="clip"` for fill artifacts (picture)                                                                                                                                       |         3 |
| B25 | `flush` for edge-owning artifacts; search and rows share the edges                                                                                                                                                    | L:646, L:160 [R]                                    | `body="flush"` removes the inset                                                                                                                                                                                                                         |         1 |
| B26 | Artifact ground: a pane may declare `ground="artifact"`; its rail recedes; supports keep their own ground (no subject/support role yet)                                                                               | L:24 items 4, 6; SP:L4 [R]                          | `data-ground` attribute; tokens from `ground/`                                                                                                                                                                                                           |         1 |
| B27 | Pane furniture reserves a band; it never covers the subject; the picture's failure line uses the pane's failure slot                                                                                                  | L:24 item 3, L:921 item 3 [R]                       | `band: { top?: ReactNode; bottom?: ReactNode }` → body becomes `grid-template-rows: auto 1fr auto`                                                                                                                                                       |         4 |
| B28 | Artifact frame: always-on 1 px hairline on the artifact ground, default flex fill, optional label and head                                                                                                            | L:623, L:659, L:150 [R]                             | `<figure>` with `outline: 1px solid var(--pe-line)`, `flex: 1`, `<figcaption>` head                                                                                                                                                                      |         7 |
| B29 | Section: label head (`t-upper` section head) with facts aside; optionally foldable; one-open groups; a section the person closes stays closed                                                                         | L:660, L:213 [R]; native element [I]                | foldable → `<details>`/`<summary>`, group → `name=` (exclusive accordion); else `<section>`                                                                                                                                                              |         9 |
| B30 | Sections near the viewport render first; visited content is retained                                                                                                                                                  | L:85 [R]; mechanism [I]                             | `content-visibility: auto; contain-intrinsic-size: auto 12rem` on section bodies (not a virtualizer, PRECEDENT finding 5; sections are few)                                                                                                              |         1 |
| B31 | Provenance: one quiet line saying where the numbers came from, distinct from the facts                                                                                                                                | house rule 8, SP:I6 [R]                             | `<p>` at `t-small` `ink-2`                                                                                                                                                                                                                               |         2 |
| B32 | Hover and focus move no layout in any of the above                                                                                                                                                                    | SP:L3, L:126 [R]                                    | rail controls reserve their frame; no hover rule changes size                                                                                                                                                                                            |         0 |
|     | **Total (TSX + CSS)**                                                                                                                                                                                                 |                                                     |                                                                                                                                                                                                                                                          | **≈ 211** |

## Public surface

```ts
// split.tsx
type Side = { floor?: number; fold?: string }; // `fold` = the lip's name; presence makes the side foldable
export function Split(p: {
  id: string; // persistence key
  axis: "row" | "column";
  sized: { side: "start" | "end"; px: number; max?: number };
  start: ReactNode;
  end: ReactNode;
  startSide?: Side;
  endSide?: Side;
}): JSX.Element;

// surface.tsx
export function Surface(p: { children: ReactNode }): JSX.Element;
export const FaultReport: Context<(error: unknown, pane: string) => void>;
export function useBusy(active: boolean, what?: string): void;
/** A lazy chunk's Suspense fallback: busy on its owner while it loads; `what` names it (default "loading"). */
export function Loading(p: { what?: string }): null;

// pane.tsx
export function Pane(p: {
  id: string;
  title: string | readonly string[]; // crumb when an array
  help?: string;
  tabs?: {
    items: readonly { id: string; label: string }[];
    value: string;
    onChange(id: string): void;
  };
  meta?: ReactNode;
  modes?: ReactNode;
  actions?: ReactNode;
  body?: "inset" | "flush";
  scroll?: "auto" | "clip";
  ground?: "artifact";
  band?: { top?: ReactNode; bottom?: ReactNode };
  busy?: boolean;
  children: ReactNode;
}): JSX.Element;

// frame.tsx
export function ArtifactFrame(p: {
  label?: string;
  head?: ReactNode;
  children: ReactNode;
}): JSX.Element;
export function Section(p: {
  label: ReactNode;
  aside?: ReactNode;
  fold?: "open" | "closed";
  group?: string;
  children: ReactNode;
}): JSX.Element;
export function Provenance(p: { children: ReactNode }): JSX.Element;
```

Cross-family seams: rail actions, modes and tab faces are `write/` controls passed as nodes; the help hint is `overlay/`'s hint; the scroll root is `list/`'s scroll primitive; `--rail-h`, `--gutter`, `--pe-line*` and grounds are `ground/` tokens. Pane defines none of them.

## Splitter: hand-rolled, not `react-resizable-panels`

The smaller honest answer is ~60 lines of our own (B3, B6–B10, B12–B13). The library covers drag, px floors and collapse, but every behavior beyond those stays ours either way: stacking (B4), narrow mutual exclusion (B5), the lip (B10), `Activity` retention (B11), preview-then-commit through a non-inheriting `--pane-size` (B6), and auto-fold on container shrink, which the library leaves to a consumer `ResizeObserver` (precedent §4). Library glue is ~30–45 lines per split plus those ~45 lines, so it costs more and adds a dependency, the nested-direct-children rule and the collapse drag dead zone (precedent §4, issue #269). Our splits are binary by grammar, which makes the drag math one clamp. [I, from precedent costing]

## Falsifiers

**jsdom (Vitest), deterministic:**

1. _Clamp_: the exported pure `clampSize(px, box, floorA, floorB, gutter, max)` returns `floorA` at 0, `box - floorB - gutter` at ∞, `max` when lower; falsifies B3/B12 math.
2. _Narrow detection_: a mocked `ResizeObserver` entry of 447 px on a default row split sets `data-narrow`; 448 px clears it; a 0×0 entry leaves the previous value; falsifies B4's threshold and the hidden-geometry rule.
3. _Mutual exclusion_: row split, both sides foldable; focus an input in `end`; feed a narrow entry → `start` renders its lip and `end` its body; press the `start` lip → `end` folds and `start` opens; feed a wide entry → both open. Falsifies B5 and "last-focused stays open".
4. _One foldable side_: narrow with only `start` foldable folds `start` even when `start` was last focused, and never sets the stacked layout. Falsifies the B4/B5 reconciliation.
5. _Retention_: type into an input inside `start`, fold it, unfold it → the value survives; an effect inside logs cleanup on fold. Falsifies B11.
6. _Keyboard seam_: ArrowRight ×3 on the separator raises `aria-valuenow` by 24; End stops at `max`; Enter folds a foldable side. Falsifies B8.
7. _Persistence_: a mocked `localStorage` that throws on access still renders at `sized.px`; a stored size is restored on remount. Falsifies B13.
8. _Busy owner_: `useBusy(true)` inside a Pane inside a Surface sets `data-working` and `aria-busy` on the Pane only; with none in the Pane, on the Surface. Falsifies B21's ownership (the "outermost draws" part is CSS, proven in the browser drive).
9. _Fault_: a body that throws renders its message and a retry in the body, the rail stays, the reporter is called once, the pane wears `data-tone="caution"`; retry remounts the body. Falsifies B22/B23.

**Browser drive, Chrome for Testing 159 (the checkout's test browser), one fixture page:** outer row split (`start` foldable "Systems", sized 420, max 760) whose `end` holds a column split (sized 176) whose `end` holds a row split with no foldable side. Drive the viewport width from 1600 → 900 → 640 → 447 → 360 and height from 900 → 300 → 160; at each step drag each seam to both extremes.

- Every side's rect is ≥ its floor on its axis, or that split is stacked (no foldable side) or folded to a lip (foldable side). Proves B3/B4/B5 on real layout, which jsdom cannot.
- `document.documentElement.scrollWidth === clientWidth` at every step, including with a folded lip. Proves L:1010 does not recur.
- After narrowing to 640 and back to 1600, the outer start returns to 420 px. Proves B12.
- A `PerformanceObserver('layout-shift')` over hover, focus and a seam drag records 0 for panes not being resized; a long-animation-frame sample during a 20-step drag shows no React commit in descendants until release. Proves B6/B32 (SP:L3, L:96).
- Folding the outer start via its chevron, then pressing the lip, restores its size and its scroll position and an input's text. Proves B10/B11 in the real engine.
- Screenshot pair at 1600 and 447 with an annotated outline on the focused pane and a busy sweep on one nested pane only. Proves B20 and B21's "outermost draws" CSS. A screenshot is testimony for look; the rect and shift numbers are the proof.

## Budget versus ceiling

Estimated ≈ 211 lines (TSX + CSS) against the 250 ceiling: split ≈ 85, pane ≈ 80, surface/work/fault ≈ 20 inside those, frame/section/provenance ≈ 26, CSS ≈ 20 beyond Tailwind. Headroom ≈ 39 lines. If the ceiling counts CSS separately the TSX is ≈ 190. The largest uncertainty is B21's sweep and B23's boundary; if either overruns, B30 and B9 are the first to simplify.

## Dropped on purpose

- **Surface scroll-away head** (L:646, 2026-09-17): superseded by two chrome layers, topbar then pane heads, nothing between (L:26, ADR 0035).
- **Floor boundary** (`PaneFloorBoundary`, L:696): floors are declared per side and clamped in CSS, so an inner split's floor never propagates to its parent; there is nothing to fence. [I]
- **Pane obstacle selector** (`PANE_OBSTACLES`, used by `scene/stage-controller.ts` to frame the subject clear of docked furniture): with bands reserved (B27) nothing in the field covers the subject; floaters are `overlay/`'s and that family exports its own selector. [I, see Q4]
- **Floating pane overlay at a corner** (`PaneOverlay place="tr"`): replaced by bands (L:24 item 3). [R]
- **Corner resize grips on panes** (L:87): panes have none. [R]
- **Hide / collapse buttons in pane heads** (L:75): the seam and floor minimize. [R]
- **The work chip** (L:104): superseded by the owner sweep (L:105). [R]
- **Native `title` for meta** (L:668): ADR 0069 forbids native titles; the overlay hint carries the full words. [R]
- **`piece` / `move`** (view-transition choreography used by the desk and line): frame motion, not layout grammar; belongs to the app frame or `ground/` motion CSS. [I]
- **Picture contexts and `FloaterSpec`**: the picture and `overlay/` own them. [R, L:32]
- **A standalone rail-title export for the page map**: the tutorial miniature belongs to `teach/`; it may render a `Pane` rail at miniature scale. [I]
- **Desk (Spine + Whole), Situation band, Pea dock 400 px default**: app frame (L:11, L:31, L:696). [R]
- **`react-resizable-panels`**: see Splitter. [I]
- **A `Deferred` component**: `content-visibility` on section bodies (B30). [I]

## Open questions for the owner

1. **Rail height.** L:646/L:647 say 24 px; L:50 (2026-10-26, later) says pane headers use "the existing control-plus-gutter height". Recommend: pane reads `--rail-h` only and `ground/` owns the number, so this spec states no pixel. Inspect: the `ground/` SPEC token table.
2. **Narrow width: fold or stack.** L:73 says "collapsed rail always" for foldable pairs; L:644 says a side that cannot hold its floor stacks. Recommend B4+B5 as written: a split with any foldable side folds (last-focused stays open when both are foldable); only a split with no foldable side stacks. Inspect falsifiers 3–4 and the 447 px screenshot.
3. **Column splits under their floors.** Stacking a column split means putting sides side by side, which reads wrong. Recommend: a foldable side folds; otherwise the column keeps 80 px floors and its parent side scrolls on the block axis. Inspect the 160 px-height step of the drive.
4. **Bands replace overlays and obstacles.** The 2026-11-11 default (L:24 item 3) is still unbuilt (L:921). Recommend ratifying bands, deleting the obstacle selector, and having the picture avoid only `overlay/` floaters. Inspect a `/duct-systems` picture with the section controls in a top band.
5. **Rail overflow.** L:734 parks overflow until a pane has more than one head item. Recommend no overflow menu: actions drop labels to icons by container query, then the pane's floor stops further shrink. Inspect the drive at a 220 px side with two actions.
6. **Scroll seam with `list/`.** Recommend `list/` owns the one scroll primitive (projection strip, L:81) and a pane body with `scroll="auto"` _is_ that primitive, so pane writes no scrollbar code. The `list/` spec writer must agree; the cohesion pass checks it.
7. **Sections as native `<details name>`.** Recommend yes: free keyboard, free exclusive accordion, retained closed state per element. Settings' "closed stays closed" (L:213) then needs only the route to persist `open`.
8. **Positive floors.** L:1005 asks whether a split may declare floor 0. Recommend floors below the rail thickness are clamped up to it, so no side can become a sliver without being a lip.
