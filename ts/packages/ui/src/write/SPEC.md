# write — spec

## Purpose

Everything a person or Pea presses or types to change something: the armed button, its one-line outcome, the value diff, the state cell, plain inputs, chips, the empty state, command names and key scopes.
One write lifecycle serves every control: press → busy → one-line outcome, with a single owner for "pending" and one action name shared by the human, the tutorial and Pea.
Written clean-room from doctrine, the design-system ledger, the consumer census, Modern Web Guidance and the platform. `ts/packages/kit/` was not opened.

**Tags.** `[R L<n>]` comes from a dated ruling (design-system `LEDGER.md` line n). `[SP x]` comes from `SURFACE-PHILOSOPHY.md` rule x. `[H n]` is a house taste rule. `[P]` means platform behaviour taken from the Modern Web Guidance text and still to be checked by the browser drive. `[I]` means inferred by this writer, so the owner may overturn it. `[C]` was read from consumer code. The only consumer files read were `ts/apps/web/src/work/{use-work,cell-handle,command-button,use-command}.ts(x)`, opened to learn how Work, undo and held outcomes reach the page.

## Nouns

- **act**: `(signal) => Promise<Outcome>`. This is the work a control does. It closes over Work or page state, takes no payload, and maps a thrown error to `error`.
- **outcome**: `{ kind: ok | refused | error, text, detail?, by }`, shown on one line. A refusal is not an error.
- **command name**: `--pe.<route>.<verb>`, the DOM-addressable identity of an effect that leaves the route.
- **registry**: the one module-scope `Map<key, Entry>` in `write/`. An entry is `{ act, refusal, label, busy?, outcome?, abort? }`.
- **armed button**: a `<button commandfor command>` bound to a registry entry. With `plan`, it becomes preview-to-do and stays armed until the person ends it.
- **cell**: one value with its trichotomy (`committed`, `staged` by human or Pea, Pea's `proposal`). It keeps a local hold while its own write is in flight.
- **change**: `{ label, from, to, unit?, refusal? }`. It is drawn as a value diff, and a list of changes is the review before one write.
- **key scope**: a DOM subtree that owns chords through `@tanstack/react-hotkeys`.

## Seam contract: "pending"

1. **Source of truth.** The write registry is the only owner of busy and of the last outcome. It holds the local action state, lifted out of the component into one keyed store. React `useActionState` and `useOptimistic` are not used: the first queues repeat presses and the second snaps back before the feed lands (PRECEDENT finding 7). No control ever draws an Effect atom's `waiting`. An act that runs an Effect awaits it in promise mode and returns an `Outcome`.
2. **Identity key.** A press is keyed by its command name. A cell write is keyed by `cell:<id>`, where the caller supplies a stable id such as Work key plus path. Two mounted buttons with one name are the same control: the head draws "the same button as in the page" `[R L172]`, so both share busy and outcome.
3. **Effect stamper and durability.** `press` writes `{ busy, by, abort }` synchronously before the act starts and clears the previous outcome. Until the host answers, the control shows busy in its locked width and the outcome slot is empty. No "sending…" word appears `[R L207]`. The entry outlives unmount and remount inside the tab (pane folds, Activity), so busy comes back and the late outcome lands. A reload loses the entry, and the host History receipt becomes the record (`detached` `[C]`). A cell keeps showing the typed value as `pending` until its `committed` prop changes or the outcome is refused or an error.
4. **Wire boundary.** The DOM is the wire: `<button commandfor="pe-commands" command="--pe.<route>.<verb>">`. The payload is none, because an act reads its inputs from Work or page state. Pea stages Work first and then presses, which is how the human and Pea share Work `[AGENTS Posture]`. `press(name, by)` resolves to an `Outcome`, and `commands()` lists mounted names with their label, refusal and busy state for Pea's discovery.
5. **Deleted owner.** Pending flags kept per button or per hook (in today's consumers, `useCommand`'s `busy` ref plus `pending` state, and the `CommandButton` `localError` `[C]`), any cell-local optimistic store, and the separate click/key callbacks (`invokeAction`, `HotkeyCommand`, `actionScopeKeys` in the census). Each goes when its route moves. A route that keeps one beside the registry has two owners, and that is a defect.

## Behaviors

| #   | Behavior                                                                                                                                                                                                                                                                                                                                             | Rule                                                                                                              | Mechanism                                                                                                                                                                             |                         Est. |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------: |
| 1   | One capture dispatcher sends every `--pe.*` command event to `press(event.command, "human")`                                                                                                                                                                                                                                                         | ADR 0069 §6; `[P]` the command event does not bubble                                                              | `document.addEventListener("command", h, {capture:true})` at module scope behind a `typeof document` guard for prerender. One `<div id="pe-commands" hidden>` is created on first use |                           12 |
| 2   | A repeat press while busy is refused with the reply "running"; nothing is queued                                                                                                                                                                                                                                                                     | `[SP N6]` "a slow move … refuses repeat input"; no queue `[R L246, L716]`                                         | `press` reads `entry.busy` and returns a refusal without calling the act                                                                                                              |                            6 |
| 3   | Pressing a refused control returns its reason and does not run the act; the reason shows on hover and on keyboard focus                                                                                                                                                                                                                              | `[R L274, L622]` refusal is the only inert state and an inert button without a reason cannot be built; `[R L611]` | `aria-disabled="true"` and never native `disabled`, so focus is kept `[P]`. The reason goes through overlay's `interestfor` hint `[I]`                                                |                            8 |
| 4   | Busy keeps the button's width and focus, and sets `aria-busy`                                                                                                                                                                                                                                                                                        | `[R L104]` presses own busy; `[SP L3]`                                                                            | The label stays in flow with `visibility:hidden` while a glyph sits over it; `aria-disabled` while busy                                                                               |                           10 |
| 5   | The outcome is one inline line beside the control. It is never a toast, and a composer shows refusals under Send                                                                                                                                                                                                                                     | `[R L104, L207]`; `[SP I6]`                                                                                       | `<output>` on the button's line, cut off with an ellipsis. `role=status` for ok and refused, `role=alert` for error `[P]`                                                             |                           25 |
| 6   | Refused and error outcomes are caution and differ: an error's text takes a wavy underline, a refusal (it touched nothing) does not; alarm stays for drift, over-limit and blocking damage                                                                                                                                                            | `[R L25]`; `[R L24 (1)(2)]`; `[R L619]`                                                                           | `data-tone` from the outcome kind; `error` adds `underline decoration-wavy`                                                                                                           |                            3 |
| 7   | Outcome details sit one press away                                                                                                                                                                                                                                                                                                                   | `[SP I6]` (the why is one keypress away)                                                                          | Native `<details>` in the outcome line, zero JS                                                                                                                                       |                            6 |
| 8   | One outcome mark covers step lists (queued, busy, ok, refused, error)                                                                                                                                                                                                                                                                                | `[R L22]` StepMark speaks the outcome vocabulary                                                                  | The glyph used by #5 is exported as `OutcomeMark`                                                                                                                                     |                            8 |
| 9   | Button kinds are quiet, framed (the default) and commit, with `nav` as a direction. Labels are required and lowercase as the data says; `children` gives a rich face. A refused commit drops its blue fill, and the commit ring draws 2 px outside the fill (L16). Native attributes pass through, so a write button can trigger a popover or dialog | `[R L278, L622]`; `[R L662]` commit is the one filled blue; `[R L24(9)]` links take ink                           | `data-kind` plus the CSS in #20                                                                                                                                                       |                           25 |
| 10  | An icon-only button still has its label, shown as its hint                                                                                                                                                                                                                                                                                           | `[R L912]` owed icon-only verb                                                                                    | `aria-label` = label; hint through overlay `[I]`                                                                                                                                      |                            3 |
| 11  | Busy and refused together can be drawn: busy wins the face, the refusal still answers `press`                                                                                                                                                                                                                                                        | `[R L912]` "busy-and-refused verb is unrenderable"                                                                | Entry state precedence                                                                                                                                                                |                            2 |
| 12  | Preview-to-do is one button: the first press plans, the review (a list of changes) opens beside it, and Escape or a click away leaves it armed and drawn active until apply or cancel                                                                                                                                                                | `[SP P2]`; `[SP N7]` "stay armed … show the active version"; `[R L30]` a write's review is its preview            | `plan` act → popover from overlay, rendered inline with no portal. The apply button is named `<name>.apply` and stays mounted while armed. `aria-expanded`                            |                           45 |
| 13  | A stale plan is drawn stale and re-plans on the next press                                                                                                                                                                                                                                                                                           | `[R L905]` preview freshness has no mark (owed)                                                                   | `Plan.stale` → `data-stale` on the armed face                                                                                                                                         |                            5 |
| 14  | Stop aborts the act in flight                                                                                                                                                                                                                                                                                                                        | Users keep Stop and cancel `[AGENTS Posture]`                                                                     | `AbortController` per entry; `stop(name)`                                                                                                                                             |                            5 |
| 15  | The human, the tutorial and Pea press the same control and get the same refusal, busy state and outcome                                                                                                                                                                                                                                              | ADR 0069 §6; MAP falsifier `ub-pane-write-teach`                                                                  | `press(name, by)` is the only door; `commands()` lists `button[command^="--pe."]` entries                                                                                             |                           12 |
| 16  | A hidden route tab cannot press; an action admitted while visible still finishes                                                                                                                                                                                                                                                                     | `[R L164]`                                                                                                        | The act is registered in `useEffect`, which Activity cleans up on hide, while busy lives in the entry and survives                                                                    |                            6 |
| 17  | A value diff reads old → new (no unit), and a missing value is a word, never zero                                                                                                                                                                                                                                                                    | `[R L175, L811]`; `[R L177]`; `[H 2]`                                                                             | `<del>`/`<ins>`-free spans: from in ink-2, an arrow glyph, to in ink                                                                                                                  |                           12 |
| 18  | Edits pile up as a list of changes shown old → new before one write, and a refused item says why                                                                                                                                                                                                                                                     | `[R L175, L811]`                                                                                                  | `Changes` = a plain list of #17 rows with a trailing reason in caution; the review body of #12                                                                                        |                           15 |
| 19  | One focus ring, owned by ground. A text field's ring belongs to its frame                                                                                                                                                                                                                                                                            | `[R L86]`                                                                                                         | Write sets nothing on focus except `:focus-within` on the frame, using ground's rule                                                                                                  |                            2 |
| 20  | Every framed control (framed press, input, switcher, select trigger, cell) is one family: one hairline, height, 3 px radius and inset, and hover never changes layout                                                                                                                                                                                | `[R L274, L623, L624]`; `[R L126]`                                                                                | One `[data-control]` CSS rule over ground tokens; a transparent border is reserved on quiet                                                                                           |                           20 |
| 21  | Input and textarea are native, with the frame showing at rest; a label is a plain `<label>` (no `Label`)                                                                                                                                                                                                                                             | `[R L1001]`; `[SP Rejected]` "inputs with no visible frame at rest"                                               | `<input>`; the textarea grows with `field-sizing: content` `[I]`                                                                                                                      |                           25 |
| 22  | A cell's unit lives inside its frame, and pressing the unit text edits (`Input` takes no unit)                                                                                                                                                                                                                                                       | `[R L804, L921, L1001]`; `[SP N7]`; `[SP P1]`                                                                     | `<label data-control><input/><span>cfm</span></label>`, so the native label focuses the input `[P]`                                                                                   |                            6 |
| 23  | Cell at rest shows the value in its frame. Click or Enter edits, Enter or blur commits, Escape restores. The edit machinery mounts on edit only                                                                                                                                                                                                      | `[R L670]` mount on edit; `[R L175]` typing is the decision; `[I]` blur commits                                   | A `<span>` swaps to an `<input>`                                                                                                                                                      |                           30 |
| 24  | A staged value is bold (unsaved). A Pea proposal is a whole-cell pea fold, and when proposal and staged both stand, the fold plus "pea proposes X"                                                                                                                                                                                                   | `[H 6]`; `[R L371–390, L665]`; `[R L659]`                                                                         | `data-staged`, `data-proposal`, `data-contest` attributes; the fact goes in the cell hint                                                                                             |                           15 |
| 25  | Drift (Revit's `model` moved under an open or staged edit) and locked (plus reason) are the cell states; the rest are struck (COHESION)                                                                                                                                                                                                              | `[R L664]`; `[R L659]`; `[R L670]`; `[SP I2]`, `[R L71]` static damage                                            | `model` is captured while the cell is clean; when it moves, the frame takes ground's `data-damage` and the hint "Revit has X"                                                         |                           20 |
| 26  | Cell write: pending holds the typed value. When it is written the cell goes back to rest. When it is refused or fails, the prior value comes back, the reason sits beside the cell, the row does not move, and focus stays                                                                                                                           | `[R L244, L673]`; `[R L253]` state is never lost on failure                                                       | Entry `cell:<id>` with `{ typed, base }`. Draw `typed` until `committed !== base` or the outcome is not ok. The reason sits in a reserved inline-end slot                             |                           30 |
| 27  | Undo on a cell is revert: a framed icon press that clears the staged edit back to committed. Timeline undo stays with the route                                                                                                                                                                                                                      | `[R L274]` revert is a framed `Undo2` press; `[C]` `useWork().undo` steps the host timeline                       | `act({ clear: "staged" })`; accept and dismiss a proposal use the same `act`                                                                                                          |                           10 |
| 28  | A choice cell picks from one searchable picker                                                                                                                                                                                                                                                                                                       | `[R L411, L670]`; `[R L586]` every picker is searchable                                                           | A `pick` slot that list's menu face fills (open question 4)                                                                                                                           |                            5 |
| 29  | Switch (`row` for a line of its own): a host write with pending, and its refusal printed in caution under the label as well as in the hint                                                                                                                                                                                                           | `[R L633]`; MWG: a checkbox for one binary choice `[P]`                                                           | `<input type=checkbox role=switch>`; `act(next)` held locally until it settles (no name, COHESION)                                                                                    |                           30 |
| 30  | The switcher is the only exclusive choice among 2 to 5 options                                                                                                                                                                                                                                                                                       | `[R L668]`; MWG decision matrix `[P]`                                                                             | A native radio group in a `<fieldset>`, which gives arrow keys for free `[P]`                                                                                                         |                           30 |
| 31  | A fact chip is a mono value with an optional tone, hint and dashed edge (no label, no target)                                                                                                                                                                                                                                                        | `[R L474, L633]`; `[SP N4]`; `[H 6]` mono means measured                                                          | `<a>` when `href`, `<button>` when `onPress`, else `<span>`                                                                                                                           |                           25 |
| 32  | The empty state has two stories, "nothing in scope" and "filtered to nothing", and each must carry its exit                                                                                                                                                                                                                                          | `[H 9]`; `[SP B1]` two empty stories with required exits                                                          | A discriminated union makes an empty state without an exit impossible to build                                                                                                        |                           20 |
| 33  | Keys go through `@tanstack/react-hotkeys` as the one door. Pane scope is a DOM target, and there is no active-pane atom                                                                                                                                                                                                                              | `[R L575]`                                                                                                        | `useKeys(scopeRef, keys)` calls `useHotkey(chord, fn, { target, meta })`                                                                                                              |                           15 |
| 34  | A verb's chord is declared on its command and presses the same name. Keyboard and pointer share in-flight guards                                                                                                                                                                                                                                     | `[R L552–559, L220, L629]`; `[R L203]`                                                                            | A key entry `{ chord, name }` runs `press(name, "human")`                                                                                                                             |                            4 |
| 35  | Chord labels are written; Tutorial reads the live registrations                                                                                                                                                                                                                                                                                      | `[R L220, L675]`                                                                                                  | `chordLabel = formatForDisplay`; teach reads `useHotkeyRegistrations()` plus `meta`                                                                                                   |                            3 |
| 36  | An IME composition never commits a cell or submits                                                                                                                                                                                                                                                                                                   | `[R L154]`; MWG forms §7 `[P]`                                                                                    | `if (e.nativeEvent.isComposing) return`                                                                                                                                               |                            1 |
|     | **Total**                                                                                                                                                                                                                                                                                                                                            |                                                                                                                   |                                                                                                                                                                                       | **~515 TS + ~120 CSS ≈ 635** |

## Public surface

As built (`8b30fd84b`) and amended by the write loss-audit rulings (COHESION, 2026-12-09). This block is the contract; the rows below keep their history.

```ts
// command + outcome (index.tsx re-exports all)
export type Presser = "human" | "tutorial" | "pea";
export type Outcome = {
  kind: "ok" | "refused" | "error" | "advisory";
  text: string;
  detail?: string;
  by?: Presser;
};
/** `input` is the staged intent a non-human press may carry; null/void = no line (detached). A throw is `error`. */
export type Act = (
  input: unknown,
  by: Presser,
) => Promise<Outcome | null | void> | Outcome | null | void;
export type CommandName = `--pe.${string}`;
export function press(name: CommandName, by: Presser, input?: unknown): Promise<Outcome | null>;
export function commands(): {
  name: CommandName;
  label: string;
  refusal: string | null;
  busy: boolean;
}[];
export function useCommand(name: CommandName): { busy: Presser | null; outcome: Outcome | null };

// controls
type Pass = Omit<
  ButtonHTMLAttributes<HTMLButtonElement>,
  "disabled" | "title" | "className" | "onClick" | "name"
>;
type Look = Pass & {
  label: string; // the accessible name; the face too unless `children` gives a rich one
  children?: ReactNode; // thumbnail, key hint, two lines
  icon?: ReactNode;
  iconOnly?: boolean;
  kind?: "quiet" | "framed" | "commit";
  nav?: "back" | "forward" | "out";
  hint?: string;
  refusal?: string | null;
};
export type Plan = { sentence: string; rows: readonly ReactNode[]; apply: Act };
export type ButtonProps = Look &
  (
    | { onPress?: () => void; busy?: boolean; pressed?: boolean } // local; a popover trigger needs only `commandfor`
    | ({ name: CommandName } & (
        | { act: Act }
        | { plan: (input: unknown, by: Presser) => Promise<Plan | Outcome> | Plan | Outcome }
      ))
  );
export function Button(p: ButtonProps): JSX.Element; // a named button owns `commandfor`/`command`; a passed one is ignored
export function OutcomeLine(p: Outcome | { kind: "busy"; text: string }): JSX.Element;
export function OutcomeDetails(p: { detail?: string | null }): JSX.Element | null;
export function ValueDiff(p: { from: unknown; to: unknown }): JSX.Element;

export interface CellProps {
  label: string;
  value: unknown;
  model?: unknown; // Revit's value now: moving under an open or staged edit shows drift
  staged?: "human" | "pea";
  unit?: string;
  placeholder?: string;
  locked?: string | null;
  format?: (value: unknown) => string;
  parse?: (text: string) => unknown; // a throw is a local refusal
  onDraft?: (text: string) => void;
  onNavigate?: (key: string) => void;
  pick?: (choose: (value: unknown) => void) => ReactNode;
  commit: (value: unknown) => ReturnType<Act>; // pending until it settles; the pending text mutes (a cell's or switch's own input only)
}
export function Cell(p: CellProps): JSX.Element;
export function Input(p: InputHTMLAttributes<HTMLInputElement>): JSX.Element;
export function Textarea(p: TextareaHTMLAttributes<HTMLTextAreaElement>): JSX.Element;
export function Switch(p: {
  label: string;
  checked: boolean;
  act: (next: boolean) => ReturnType<Act>;
  refusal?: string | null; // printed under the label and in the hint
  says?: string;
  row?: boolean;
}): JSX.Element;
export function Switcher<T extends string>(p: {
  label: string;
  value: T;
  options: readonly { value: T; label: string; hint?: string }[];
  onChange: (value: T) => void;
}): JSX.Element;
export function Chip(p: {
  children: ReactNode;
  tone?: "caution" | "alarm" | "done" | "pea";
  hint?: string;
  dashed?: boolean;
}): JSX.Element;
export function Empty(p: {
  story: "scope" | "filter";
  exit: string;
  children: ReactNode;
}): JSX.Element;

export type Key = { chord: Hotkey; label: string } & ({ name: CommandName } | { run: () => void });
export function useKeys(
  keys: readonly Key[],
  scope?: RefObject<HTMLElement | null>,
  o?: { ignoreInputs?: boolean; enabled?: boolean },
): void;
export const chordLabel: (chord: string) => string; // formatForDisplay
```

Dropped at the loss audit (zero consumers): `Input.unit`, `Label` (write `<label className="text-ink-2">`), `Chip.label`, the `SwitchRow` alias (write `<Switch row>`), `ValueDiff.unit`, the textarea `3lh` floor.

**Named commands the routes give at migration** (loss audit fix 4: their presses show busy, land a line, and Pea can press them). Grammar `--pe.<route>.<verb>`:

| Control                           | Name                               |
| --------------------------------- | ---------------------------------- |
| Stop (work band)                  | `--pe.work.stop`                   |
| Undo / redo (work band)           | `--pe.work.undo`, `--pe.work.redo` |
| Choose write scope (duct systems) | `--pe.duct-systems.choose-scope`   |

## Falsifiers

**jsdom (`ts/packages/ui/tests/write.test.tsx`).** jsdom has no native Invoker Commands, so each test dispatches the event Chromium would send: `Object.assign(new Event("command"), { command })` on `#pe-commands`.

1. **Refusing, not queueing.** The act returns a deferred promise. Fire the button's own `command` attribute twice, then `press(name, "pea")`. The act must be called once. The second and third calls must resolve `refused` "running". The button must show `aria-busy="true"` and `aria-disabled="true"`, keep its label node in place, and keep `document.activeElement` on itself. Resolve the deferred and press again: the act runs a second time. This proves N6 refuses instead of queueing for every presser. It does not prove width or pixels.
2. **Outcome states.** Acts that return ok, refused and error, and an act that throws, must render `<output data-outcome=…>`: role `status` for ok and refused, role `alert` for error, the tone attribute caution for refused and error, and the thrown message in `<details>`. With `refusal="pick a document"` the act is never called and `press` resolves refused with that text. This proves the outcome contract and that a throw becomes an error without an unhandled rejection.
3. **Same name, same effect.** Mount the same `name` twice (a head copy and a page copy). Firing the command event read from copy A's DOM attribute, `press(name, "pea")`, and a `useKeys` chord must produce identical act calls and identical busy and outcome state on both copies. The Pea path stamps `by: "pea"`. This proves one control for the human, Pea and keys, and the busy that both copies share. It does not prove that a native click dispatches `command`.
4. **Cell hold.** Commit "12" while `committed` = 10. The cell draws 12 as `data-state="pending"`. An ok outcome while `committed` is still 10 keeps it pending. Re-render with `committed` 12 and it returns to rest. Next case: a refused outcome draws 10 with the reason beside it and keeps focus. Unmount and remount mid-flight, and busy comes back. This proves the seam contract (the snap-back gap and durability) and L244.
5. **Prerender.** Importing `@pe/ui/write` in Node without `document` does not throw.

**Browser drive (Chrome for Testing 159, a real page; lane per `execute`).** Run on one page with a framed button, a plan button and a cell:

- Mouse click, Enter, Space, the chord, and `document.querySelector('button[command="--pe.swatch.go"]').click()` must each produce exactly one act call. That proves native `commandfor` → capture dispatcher with no `onClick`.
- `getBoundingClientRect().width` must be the same at rest, busy and with an outcome, and a `layout-shift` observer must read 0. That proves L3 and #4.
- Focus stays on the button during busy. A click during busy is refused.
- The plan button opens its review. Escape closes it, `aria-expanded` stays armed and the face reads active, and the hidden `.apply` press still applies. That proves N7 and P2.
- Pressing the unit text focuses the cell input (N7).

Not proven by either: Pea's real transport into the page (the web app owns that), host timing, and assistive-technology output.

## Budget versus ceiling

| Component                                                                  |  Est. code lines |
| -------------------------------------------------------------------------- | ---------------: |
| Registry, dispatcher, `press`/`stop`/`commands`/`useCommand` (#1–3, 14–16) |               70 |
| Button with kinds, busy and refusal, plus its CSS (#3–4, 9–11, 20)         |               95 |
| Preview-to-do (#12–13)                                                     |               50 |
| Outcome line, details, mark (#5–8)                                         |               45 |
| ValueDiff and Changes (#17–18)                                             |               30 |
| Cell with hold, states and revert, plus its CSS (#22–28, 36)               |              175 |
| Input, Textarea, Label (#21)                                               |               25 |
| Switch and switch row (#29)                                                |               30 |
| Switcher (#30)                                                             |               30 |
| Chip (#31)                                                                 |               25 |
| Empty (#32)                                                                |               20 |
| Keys and chord label (#33–35)                                              |               20 |
| Slack for real edges                                                       |               20 |
| **Total**                                                                  | **≈ 635 of 900** |

Proposal: lower the `write` ceiling to **700** once the implementer lands under it (open question 6).

## Dropped on purpose

- **`useActionState` and `useOptimistic`.** The first queues repeat presses and the second snaps back before the feed lands. The registry does the job of both in fewer lines.
- **Native `disabled`.** It is banned by ruling `[R L274]`.
- **Toasts and a status word while sending** `[R L104, L207]`.
- **WebMCP `registerTool`.** It is still an Origin Trial (ADR 0069 §6), and `commands()` is the future seam for it.
- **A payload on the command wire.** Acts read Work, so Pea stages and then presses. A payload would be a second input path.
- **`CellCollection` as a component.** Staged cells already pile up in Work, so a collection is `Changes` plus one armed button. Arrow keys across cells belong to list's table face.
- **A cell-local optimistic store, `cellFromDraft`, and `unitWord`.** These are consumer adapters over `useWork`. They belong to the web app's Work adapter, not to the UI base.
- **`ButtonGroup`.** It becomes one `[data-control]` group rule in the CSS of #20 that cuts off with an ellipsis (`[SP L3]`), with no component.
- **`RunMark`, `StepMark`, `chipRecipe`.** They fold into `OutcomeMark` and `Chip`. There are no className recipes.
- **The `KeyHint` glyph, `GestureKey`, `SelectionBoxKey`, `SelectInRevitIcon`.** They are drawn in `teach/`; write owns only the chord string.
- **`ScopeGestures` and `ScopeGesture`.** One pointer scheme belongs to `scene/` `[SP N2]`.
- **`ShedWords`, `Thumb`, `FileChip`.** These are layout or chat-product pieces, not writes.
- **Feature detects and polyfills.** They are covered by the browser policy, even though MWG suggests them.

## Open questions for the owner

1. **Held and detached outcomes.** The host also answers `held` (it kept a synchronize or overwrite for you, ADR 0038/0052) and `detached` (this tab stopped waiting) `[C]`. _Recommend:_ `held` becomes `refused` carrying the host's own sentence, caution as waiting is `[R L632]`, with the consent answer living in the topbar sweep `[R L26]`. `detached` leaves no outcome: the button rests and History holds the receipt. _Inspect:_ `ts/apps/web/src/work/use-command.ts:125`.
2. **Mark the presser.** When Pea presses, should the outcome wear the pea mark? _Recommend:_ yes, a leading `pea` word in the pea tone, with human and tutorial left unmarked (`[SP I3]`: hue only when a specific actor acts). This pays part of `[R L901]` "outcomes are orphans".
3. **"Written" versus the ruling "no written state" `[R L371–374]`.** _Recommend:_ "written" is only the transient ok receipt; the cell drops back to rest, and saved or unsaved stays with the trichotomy. Please confirm.
4. **Choice cell.** Use list's searchable menu face, or `<select>` with `appearance: base-select` (Chromium 135, no JS; the 2026-09-01 rejection `[R L411]` came before it)? _Recommend:_ list's menu face, because base-select cannot search `[R L586]`.
5. **Verbs on a row.** Do row verbs in the context menu get command names (`--pe.<route>.<verb>.<subject>`), so Pea can press them? _Recommend:_ yes, and a duplicate _different_ act on one mounted name fails in dev. Today the same name in two places is deliberate (`[R L172]`).
6. **Ceiling.** _Recommend:_ lower `write` from 900 to 700 after the implementer measures.
7. **Blur commits a cell.** _Recommend:_ yes, because typing is the decision `[R L175]` and Escape is the way out. The other option is Enter-only, as tables usually do.
8. **How long an outcome stays.** _Recommend:_ it stays until the next press of that name (a receipt is evidence, `[R L523]`). It does not fade on a timer.
