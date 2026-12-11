# teach — SPEC

Status: spec, 2026-12-09, clean-room (ADR 0069). Ceiling 300 code lines; estimate ~245.

## Purpose

Show, on the thing itself, what the person's attention is touching: a subject's reach, a citation, selection, damage, and the key that drives it.
Make every page explain itself on one keypress (`Alt+/`) from what the page already declares, never from a second registry.
Hold no app state: `teach` paints and measures; the meaning of a subject lives in `@pe/web-kernel`.

**Sources.** Read: `docs/design/SURFACE-PHILOSOPHY.md`, `house`, the design-system ledger (lines cited `L<n>`), PRECEDENT sheet, the overlay tour notes, the consumer census, Modern Web Guidance (`persistent-app-tours`, `tooltip`, `accessibility`). To see how subjects, members, mentions and citations are used today I opened `ts/packages/web-kernel/src/{attention.tsx,revit/element-target.ts,scene/footnotes.tsx,shell/subject.ts}` and consumers `ts/apps/web/src/route/{help.tsx,teaching.ts}`, `ts/apps/web/src/routes/{fans.tsx,__root.tsx}`, `ts/products/fans/web/src/mount.tsx`, `ts/products/duct-systems/web/src/screen/{inbox.tsx,run-detail.tsx}`, `ts/products/ducts/web/src/subject-text.ts`. Nothing under the retired kit was opened.

**Tags.** `R` = taken from a cited ruling or doctrine. `P` = platform behavior confirmed by Modern Web Guidance or the precedent sheet. `I` = my inference; unverified.

## Nouns

- **subject**: one thing the person can point at (an element, a run, an issue). Its identity is a key, `kind:id` (L115: kinds are open strings).
- **mark**: a DOM element that stands for a subject. It declares identity with `data-subject` (L72: "DOM marks declare identity").
- **rung**: how strongly attention touches a mark right now: `selected` > `hover` > `cited` > `lit`, plus `landed`. Absent at rest (L28, L115). Keyboard focus is not a rung (L86, L115).
- **reach scope**: one delegated listener per surface. It turns pointer or focus entering a mark into "this key is reached" (L72: "one delegated scope writes hover").
- **subject word**: a subject named in text. It shows the subject's name or its kind, plus a footnote number, and never a raw id (I1, L123).
- **damage**: blocking state painted on the element, row or cell itself. It is static at rest (I2, L71, L89).
- **key**: the glyph for a chord or pointer gesture. Each key has one meaning everywhere (N2). Selection Box is the `BX` key glyph and Select is the reticle (N2, L170).
- **region**: a measured part of the page that the tutorial teaches. It is an element with `data-teach`, a meaningful name, and an optional purpose (L674, L756).
- **tutorial**: the `Alt+/` guide. It shows a map of the regions, steps through them, and shows each region's controls and keys (L53, L69, L105, L220, L630).

## The state/UI split (ruling)

The census puts the retired kit attention module first: 33 files, 24 names. Almost all of those names are **state**: `SubjectKey`, `AttentionDocument`, `Members`/`useMembers`, `hovered`/`setHovered`, `cite`/`leaveCitation`/`holdCitation`/`citationOwner`, `useMention`, `elementKey`. A UI base that owned them would have to depend on Effect atoms, route selection and the Revit element index. That inverts the layering, because web-kernel already wraps all of it (`web-kernel/src/attention.tsx`, `AttentionScope`, `useElementAttention`).

**Rule:** the one thing `teach` and the kernel share is the attribute vocabulary: `data-subject`, `data-reach`, `data-damage`, `data-teach`. `teach` defines how each attribute looks and how it is read. The kernel decides which value it carries. `teach` imports no atom, no route and no Revit type.

**Moves to `@pe/web-kernel/attention`.** It sits outside the `@pe/ui` ceiling. Proposed kernel ceiling: 160 lines (Q6).

| State                                                                                                                               | Why it is state                                                                             | Rule                                                 |
| ----------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| `SubjectKey` (`kind:id`, branded) and `SubjectRef {doc,key}`                                                                        | identity scoped to a document                                                               | L72, L115 (kit owned only `e:`; now the kernel does) |
| `hovered: Atom<SubjectRef \| null>` (one per app)                                                                                   | written by every reach scope                                                                | L72                                                  |
| `selection(doc)`, read from the route's Page atom                                                                                   | route Page atoms own selection                                                              | L72                                                  |
| `members(doc): Map<key, keys[]>`, the only way a plural mark lights its members                                                     | plural lighting                                                                             | L115                                                 |
| `citation: {owner, refs, focus}`; footnote number = index in `refs`; travel grace and hold                                          | citation owns numbering                                                                     | L72, L115                                            |
| `rung(doc,key)`, derived with precedence selected > hover > cited > lit, plus `landed`                                              | one ladder, selection wins                                                                  | L28                                                  |
| `useMark(key)` returns `mark(key, rung)` props (renamed from `useMention`, so it no longer clashes with the chat `@` mention, L242) | binds state to the mark vocabulary                                                          | L61 (same identity for mounted and virtual rows)     |
| `useSubjectWord(key)` returns `{mark, name, kind, note, onGo}`: the name resolver, footnote number and go-to                        | naming is data, not presentation                                                            | I1                                                   |
| `AttentionScope`: wires `reachScope` into `hovered` and provides `doc`                                                              | the one writer of hover                                                                     | L72                                                  |
| Revit target declarations (`revitTarget`, scope boundary), next to their only reader `elementTargetOf`                              | the writer and reader of one attribute format need a single owner; Revit identity is domain | L136, L143, L170, Q1                                 |

Kernel API, at its minimum:

```ts
type SubjectKey = string & { readonly subject: unique symbol }; // "kind:id"
const hovered: Atom.Writable<SubjectRef | null>;
const citation: Atom.Writable<{
  owner: string;
  refs: readonly SubjectRef[];
  focus: SubjectRef | null;
} | null>;
const members: (doc: string) => Atom.Writable<ReadonlyMap<SubjectKey, readonly SubjectKey[]>>;
const rung: (doc: string, key: SubjectKey) => Atom.Atom<Rung | null>; // Rung type imported from @pe/ui/teach
function AttentionScope(p: {
  doc: string;
  selected: Atom.Atom<ReadonlySet<SubjectKey>>;
  names: (k: SubjectKey) => string | null;
  children: ReactNode;
}): ReactNode;
function useMark(key: SubjectKey): Mark; // per-key atom subscription; only marks whose rung changes re-render
function useSubjectWord(key: SubjectKey): Word; // adds Revit target attrs into Word.mark
```

**Stays in `teach` (UI):** the rung paint and damage paint, `mark()` and `reachScope()` (pure DOM), subject-word presentation, key glyphs, region discovery and measurement, and the tutorial. `teach` keeps only local React state: whether the tutorial is open and which step it is on.

## Behaviors

| #   | Behavior                                                                                                                                                                                                                                                                                                                                                                   | Rule / ledger                                                  | Mechanism                                                                                                                          | Tag       |                              Lines |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | --------- | ---------------------------------: |
| 1   | Each rung paints a fill from the shell ladder: `selected` → `--pe-select`, `hover` → `--pe-hover`, `lit` → `--pe-indirect`; `cited` adds an ink underline color; selection wins                                                                                                                                                                                            | L28, L115, house 5 (selection and hover are fills, not hues)   | one `[data-reach=…]` CSS block, the only owner of reach paint                                                                      | R         |                                 12 |
| 2   | Reach is announced before contact: a mark under the pointer paints `hover` in the same frame, and its whole visible box is the hit target                                                                                                                                                                                                                                  | N7, L139                                                       | `[data-subject]:hover` shares rule 1's declaration; marks never shrink their hit box                                               | R         |                                  2 |
| 3   | Hover never changes layout. Reach, damage, landing and the tutorial ring only touch paint properties: reach uses `background-color`, damage uses `box-shadow: inset` plus a `background-image` tint, landing uses `outline`, SVG uses `fill`/`stroke`. Each mark state gets its own property, so focus (outline, owned by `ground`), damage and selection all show at once | L3, L71 ("never `outline`, so the focus ring wins"), L86, L128 | split of properties per state; enforced by falsifier F1                                                                            | R         |                                  0 |
| 4   | Damage sits on the thing: a steady alarm edge, tint and still glow. It never animates, under either motion preference. One `--pe-alarm` token serves DOM and SVG                                                                                                                                                                                                           | I2, L71, L88, L89, L122, L645                                  | `[data-damage]` block (SVG: `stroke`)                                                                                              | R         |                                  8 |
| 5   | A `landed` mark (the landing of a named go-to) is outline-only: no filled pill, no word box                                                                                                                                                                                                                                                                                | N4, L98                                                        | `[data-reach=landed]` outline from ground's ring token                                                                             | R         |                                  2 |
| 6   | One delegated reach scope per surface. Pointer and keyboard focus reach a subject the same way. Moving between children of one mark does not fire again                                                                                                                                                                                                                    | L72, L98                                                       | `pointerover`/`pointerout`/`focusin`/`focusout` plus `closest('[data-subject]')`, returned as a React 19 ref callback with cleanup | R+I       |                                 18 |
| 7   | `mark(key, rung)` returns the attributes. A mark carries identity, never row content, so virtual and mounted rows match                                                                                                                                                                                                                                                    | L61, L72                                                       | pure function                                                                                                                      | R         |                                  3 |
| 8   | A subject word shows its name, or its kind word when the name is unknown, plus a footnote number. It never shows a raw id. At rest it wears a plain underline (the citation motif) and never a pill. The footnote must not grow the line box                                                                                                                               | I1, L123, L659, L98                                            | `<button type=button>` with `mark` spread and text `name ?? kind`; footnote `<sup>` uses relative offset                           | R         |                                 22 |
| 9   | Pressing a subject word goes to the subject (row, picture or Revit) and lands there. It uses no native `title` attribute; any hint comes from `overlay` (`interestfor` + `popover="hint"`)                                                                                                                                                                                 | N4, L133                                                       | `onGo`; Revit attributes ride in `Word.mark` from the kernel                                                                       | R/P       |                                  3 |
| 10  | One key glyph: `<kbd>` with a written accessible name everywhere. Above 700px it shows the written chord; below, drawn modifiers in proportion. Selection Box is the smallest `BX` key and Select is the reticle                                                                                                                                                           | N2, L15, L170, L220                                            | one chord formatter from the hotkey door (`@tanstack/react-hotkeys`, Q8); width rule in CSS                                        | R/I       |                                 28 |
| 11  | A region is any element marked `data-teach`. Its name comes from `aria-label` or `aria-labelledby`; its purpose from `aria-description`. A region with no name is left out and counted as unnamed, never shown under its id                                                                                                                                                | L674, L756                                                     | `root.querySelectorAll('[data-teach]')`                                                                                            | R         |                                 10 |
| 12  | Folded regions stay listed (including descendants of a folded ancestor) and are drawn at the rail that covers them. Unavailable regions show their refusal. A region hidden without a fold (for example by `<Activity hidden>`) is not listed                                                                                                                              | L51, L833                                                      | `checkVisibility()`; `closest` of the pane family's fold marker; `data-refusal`                                                    | R         |                                  8 |
| 13  | Measurement uses one observer, and only while the tutorial is open. Changes are batched so the page is measured once per frame. Hidden or zero-size measurements never replace the last real rect                                                                                                                                                                          | L100, N6 ("zero hidden measurements never replace it")         | one `ResizeObserver` on the root and each region; on any callback, one `requestAnimationFrame` reads every rect                    | R         |                                 18 |
| 14  | Controls in a region: name, `aria-keyshortcuts`, `aria-description`, disabled (muted). Mode and view groups (`radiogroup`, `tablist`) list their options and mark the active one. Keys used in two or more regions appear once, under shared controls                                                                                                                      | L630, L675, L849, L1000                                        | DOM query plus a small role table; `data-teach-keys` on a region for keys with no control (Q4)                                     | R/I       |                                 15 |
| 15  | `Alt+/` toggles the tutorial for the current page. Another page's trigger opens that page's tutorial by click and shows no chord                                                                                                                                                                                                                                           | L105, L220                                                     | `useHotkey` only when `chord`; otherwise `open` is controlled by the caller                                                        | R         |                                  6 |
| 16  | Stepping: ArrowLeft/Right, Home/End and the index move between regions in document order; Escape closes. Opening moves focus into the step card (a user action, not page load). Closing returns focus with `preventScroll`                                                                                                                                                 | N1, MWG persistent-app-tours, L98 (Escape returns)             | local step index; `focus({preventScroll:true})`                                                                                    | R/P       |                                 14 |
| 17  | Choosing a region in the guide never operates the workspace: no fold, no focus moved into the app, no scroll                                                                                                                                                                                                                                                               | L51, N1                                                        | the only write to an app element is `style.anchorName` on the current region                                                       | R         |                                  2 |
| 18  | The current region gets a ring and an anchored step card. The ring is a `pointer-events:none` manual popover inset to the region's anchor, in the top layer so `overflow:hidden` cannot clip it. The card opens beside the region, away from it, and never covers it                                                                                                       | I5, L2, P (precedent §2.7)                                     | `overlay`'s tour-step surface; `position-try-fallbacks`                                                                            | P         |                                 12 |
| 19  | The card shows, in order: the map, the numbered index, the shared controls, then the current region's purpose and controls. This keeps B ("foldout manual") order                                                                                                                                                                                                          | L53, L69                                                       | one component                                                                                                                      | R         |                                 18 |
| 20  | The map draws region rects scaled to the root, numbered and pressable. On narrow screens it scrolls horizontally                                                                                                                                                                                                                                                           | L648, L674, N8                                                 | absolutely positioned buttons in percent of the root rect, plus 6 lines of CSS                                                     | R         |                                 14 |
| 21  | Before load, the map draws the declared reference regions. Once anything is measured, the whole map switches to measured and never mixes the two                                                                                                                                                                                                                           | L69, TUTORIAL-PRELOAD                                          | `declared` prop; `source` is either `declared` or `measured`                                                                       | R         |                                  4 |
| 22  | No `window` access at module scope (the app is prerendered)                                                                                                                                                                                                                                                                                                                | facts                                                          | observers run inside effects only                                                                                                  | R         |                                  0 |
|     |                                                                                                                                                                                                                                                                                                                                                                            |                                                                |                                                                                                                                    | **Total** | **~219 + ~25 types/exports ≈ 245** |

## Public surface

```ts
// @pe/ui/teach — DOM vocabulary
export type Rung = "selected" | "hover" | "cited" | "lit" | "landed";
export type Mark = { "data-subject": string; "data-reach"?: Rung } & {
  [k: `data-${string}`]: string | undefined;
};
export function mark(key: string, rung: Rung | null): Mark;
export function reachScope(
  onReach: (key: string | null) => void,
): (el: Element | null) => () => void;

// subject words
export type Word = {
  mark: Mark;
  name: string | null;
  kind: string;
  note?: number;
  onGo?: () => void;
};
export function SubjectText(p: { parts: readonly (string | Word)[] }): ReactNode;

// keys
export function Key(
  p: { chord: string } | { pointer: "click" | "double-click" | "right-click" | "drag" | "wheel" },
): ReactNode;
export function SelectionBox(): ReactNode; // smallest BX key
export function Select(): ReactNode; // reticle

// tutorial
export type Rect = { x: number; y: number; width: number; height: number }; // relative to root
export type Control = {
  label: string;
  keys: readonly string[];
  description?: string;
  active?: boolean;
  disabled: boolean;
};
export type Region = {
  id: string;
  label: string;
  purpose?: string;
  rect: Rect;
  state: "shown" | "folded" | "unavailable";
  refusal?: string;
  controls: readonly Control[];
};
export function useRegions(
  root: Element | null,
  on: boolean,
): { regions: readonly Region[]; unnamed: number };
export function Tutorial(p: {
  root: Element | null;
  declared?: readonly Region[];
  chord?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}): ReactNode;
```

Attribute contract, shared with `pane`, `list`, `write` and the kernel: `data-subject`, `data-reach`, `data-damage`, `data-teach` (plus `aria-label` / `aria-description`), `data-teach-keys`, `data-refusal`, and the pane family's fold marker (its name is settled in the cohesion pass).

## Falsifiers

jsdom (vitest). jsdom does no layout, so the layout claim is checked statically there and geometrically in the browser.

| #   | Test                                                                                                                                                                                                                                                                                                                                             | What it proves                                                            | Would fail if                                                                          |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| F1  | Parse `teach/*.css`. Every declaration in a rule whose selector holds `[data-reach`, `[data-damage`, `[data-subject]:hover` or the ring may only use `background-color`, `background-image`, `box-shadow`, `outline*`, `color`, `text-decoration-color`, `fill`, `stroke`. `animation` is banned in damage rules                                 | hover, reach and damage cannot change layout (L3); damage is static (L89) | someone adds `border-width`, `padding` or `font-weight` to a rung, or an infinite beat |
| F2  | Inside one reach scope: `pointerover` on a nested child of `[data-subject=a]` calls `onReach("a")` once; moving to a sibling child of `a` does not call again; `pointerout` to outside calls `null`; `focusin` behaves like pointer                                                                                                              | one delegated writer; pointer and focus are equal (L72, L98)              | a per-mark listener sneaks in, or focus is ignored                                     |
| F3  | `SubjectText` with `{name:null, kind:"fitting", note:3}` and key `e:6105264`: text is `fitting³`, `textContent` has no `6105264`, the element is a `<button>`, it has no `title`, and pressing it calls `onGo`                                                                                                                                   | I1 fallback (L123); no native title (L133)                                | a fallback reads the id, or a hint uses `title`                                        |
| F4  | `Key chord="Alt+/"` renders the same text and `aria-label` in two places; `SelectionBox` renders `<kbd>` `BX`                                                                                                                                                                                                                                    | one meaning per key (N2)                                                  | two formatters diverge                                                                 |
| F5  | **Explicit frames.** Fake only `requestAnimationFrame`, and stub `getBoundingClientRect`, `checkVisibility` and `ResizeObserver`, which delivers entries by hand. Open the tutorial; fire 5 observer callbacks; check the map is unchanged; `advanceTimersToNextFrame()` once; the map now matches the stubs and each rect was read exactly once | one measure per frame (L100); frames, not wall-clock (L70)                | measurement is synchronous per callback, or waits on a timer                           |
| F6  | Collapse a region to zero size with `checkVisibility()` false and no fold marker, then advance a frame: the region drops out. With the fold marker: it stays listed as `folded` with its last rect. An unnamed region is left out and `unnamed === 1`                                                                                            | N6 keep-last; L833; L756                                                  | hidden composers reappear, or an id stands in for a name                               |
| F7  | Press Alt+/, ArrowRight, Escape (`chord`). Focus moves into the card, then back to the opener with `{preventScroll:true}`. No app element gains `hidden`, changes `aria-expanded` or is scrolled; only `style.anchorName` changed, and it is removed on close                                                                                    | guide never operates the workspace (L51, N1)                              | stepping unfolds a pane or scrolls                                                     |
| F8  | A static guard: `teach/**/*.test.*` never uses `setTimeout`, `waitFor(`, `sleep` or `Date.now`                                                                                                                                                                                                                                                   | re-states `tutorial-test-explicit-frames` (L70)                           | a wall-clock helper returns                                                            |

**One browser drive, Chrome 159** (checkout test browser; on the teach specimen page that `ub-frame` adds to `/design-system`). In one run:

1. Record a `layout-shift` `PerformanceObserver` and every mark's `getBoundingClientRect()`. Then hover, cite, select, land and damage each subject, and Tab across them. **Pass:** cumulative shift 0; every rect equal within 0.01px; each rung's computed `background-color` differs from rest; a focused, damaged and selected mark shows outline, inset edge and fill together (screenshot pair). _Proves L3 and L28 in pixels, which F1 only argues statically._
2. Press Alt+/, resize a split, advance. **Pass:** the map's region rects, scaled back, match the live region rects within 0.5px; the ring popover's rect equals the region rect inside an `overflow:hidden` pane; the card does not intersect the region; `scrollTop`/`scrollY` unchanged after Escape. _Proves measurement, top-layer anchoring and I5/N1 on the real engine._
3. Hover an SVG subject mark: it paints `hover`, and its hint opens through `overlay` with no `<title>`. _Proves the SVG path (Q5), or records it as failing._
   Not covered by this drive: dark mode, narrow widths at 320px, and the >100ms paint / 200ms CPU tutorial budget still owed from L786 (they belong to the `ub-frame` drives owed from L983 and L996).

## Budget versus ceiling

|                                                                                                                                    |     Lines |
| ---------------------------------------------------------------------------------------------------------------------------------- | --------: |
| Old kit total for this family (PRECEDENT: attention 275 + teach 217 + use-teach 151 + teach-measure 109 + key-hint 106 + keys 298) |   ≈ 1,156 |
| Precedent minimum                                                                                                                  |   200–300 |
| This spec: CSS ~40, mark and scope ~21, subject words ~25, keys ~28, regions and measurement ~51, tutorial and map ~66, types ~14  | **≈ 245** |
| Ceiling (`tests/ceiling.test.ts`)                                                                                                  |       300 |
| Moved out to web-kernel (not counted here)                                                                                         | ≈ 120–160 |

Headroom is ~55 lines. Behaviors 14 and 19 carry the most estimation risk (they are inferred, not precedented).

## Dropped on purpose

- **All attention state** (keys, documents, hover, selection binding, members, citation numbering and travel grace, landing state) moves to the kernel. Why: it is state, and the UI base must not depend on atoms or routes.
- **Revit target declarations** move to the kernel beside `elementTargetOf`. Why: one attribute format, one owner (Q1).
- **`focus` as a reach rung.** The native `:focus-visible` ring, owned by `ground`, is the focus rung. Why: it caused the double ring (L86).
- **A separate teaching registry** (page, reference and live contexts; "teaching fact" objects). The DOM is the registry: `data-teach`, ARIA names, `aria-keyshortcuts`, roles. Why: marks declare identity (L72); a second registry drifts.
- **A layout tree that creates panes** (the old `TeachingLayoutView` role, L38/L52). `pane` owns structure, and every Pane stamps `data-teach`. Why: one owner of structure; L38's intent ("tutorial and keys come with the panes") holds because no pane can opt out.
- **Key registration, scopes and action definitions** go to `write` (package AGENTS table).
- **Teaching search syntax field by field** (operators and examples). Each search control carries it as its own `aria-description`. Why: generic; it re-opens L1000 if `list` does not supply it (Q7).
- **Native `title` and SVG `<title>` hints** (L133); an **animated damage beat** (L71, L89); the **old custom reach store** (L115); the **prose introduction** before load (L710); the **task-trace tutorial** (L777, later work).

## Open questions for the owner

1. **Where Revit target declarations live.** Recommend `@pe/web-kernel/revit/element-target.ts`, next to the parser that reads them, rather than `teach`. Check: `ts/packages/web-kernel/src/revit/element-target.ts` `elementTargetOf`.
2. **Tutorial shape.** Recommend one anchored step card that keeps B's content order (map, index, shared controls, region details), plus a ring on the live region, over B as a fixed sheet (L53). This changes the presentation of a 2026-10-26 ruling, so it needs your call.
3. **Damage paint in `teach`** beside reach (recommended: same paint-only contract, separate properties) or in `ground`.
4. **Keys with no control** (j/k, Escape): recommend `data-teach-keys` on the region (3 lines) over reading the hotkey library's registry (couples the tutorial to `write`).
5. **SVG subject hints.** `interestfor` is specified for HTML `<a>`/`<button>`. Whether SVG `<a>` works in Chrome 159 is unverified (I). Recommend running browser drive step 3 before the `overlay` implementer adds its ~40-line pointer fallback.
6. **Kernel ceiling.** Recommend a 160-line ceiling for kernel attention, so the move cannot be used to dodge the 300-line ceiling here.
7. **Search syntax in the tutorial** (L1000): recommend each search control describes itself through `aria-description`; otherwise +10 lines here.
8. **Chord display.** Recommend the hotkey library's display formatter if `@tanstack/react-hotkeys` exports one (I); otherwise a 6-line formatter here.
9. **Two mounted surfaces declaring the same key** (L958). Recommend the kernel unions member maps per document rather than "later declaration wins", so hover lights both.
