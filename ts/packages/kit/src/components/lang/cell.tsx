import { usePaneValue } from "./value";
import { land } from "./land";
import { reachProps } from "./reach";
import { useWork } from "./work";
/**
 * The cell: one grammar for a value at any scale (table td, card line, key specimen).
 * Body fill is only locked; bold is only unsaved; one squiggle wins; icons
 * never go inside a data cell. Precedence is the cascade order in cell.css.
 */
import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  useTransition,
  type ReactNode,
  type RefObject,
} from "react";

import { useScopeKeys } from "../../keys";
import { tv } from "../../lib/tv";

import { cn } from "../../lib/utils";
import "./lang.css";

const stateCellRecipe = tv({
  slots: {
    base: "relative inline-block px-(--item-pad-x) py-px [background:var(--dl-cell-fill,transparent)] [box-shadow:var(--dl-cell-ring,none)] [color:var(--dl-cell-ink,inherit)] [font-style:var(--dl-cell-italic,normal)] data-[body=locked]:[--dl-cell-fill:color-mix(in_srgb,var(--pe-ink)_6%,var(--pe-on))] data-[body=locked]:[--dl-cell-ink:var(--pe-ink-mute)] data-[body=locked]:[--dl-cell-italic:italic] data-[body=locked]:[--dl-cell-ring:none] data-[body=locked]:before:content-none data-[body=locked]:after:content-none data-[never]:[--dl-cell-ink:var(--pe-ink-mute)] data-[unsaved]:[--dl-cell-square:var(--pe-caution)] data-[unsaved]:pl-(--item-mark-pad-x) data-[unsaved]:font-bold data-[unsaved=pea]:[--dl-cell-square:var(--pe-pea-ink)] data-[unsaved=pea]:[font-weight:inherit] data-[unsaved]:before:absolute data-[unsaved]:before:bottom-0.5 data-[unsaved]:before:left-0.5 data-[unsaved]:before:size-[5px] data-[unsaved]:before:bg-(--dl-cell-square) data-[unsaved]:before:content-[''] data-[locate]:cursor-pointer aria-busy:cursor-progress data-[unit]:flex data-[unit]:min-w-[3.25rem] data-[unit]:items-center data-[unit]:gap-[3px] [&[data-unit]:not([data-body])]:[--dl-cell-ring:inset_0_0_0_1px_var(--pe-line-2)] [&[data-seam]:not(:has(:focus-visible))]:[--dl-cell-ring:none] [&[data-seam]:not(:has(:focus-visible))]:outline-1 [&[data-seam]:not(:has(:focus-visible))]:outline-dashed [&[data-seam]:not(:has(:focus-visible))]:outline-line-2 [&[data-seam]:not(:has(:focus-visible))]:-outline-offset-1 [&[data-locate]_[data-slot=cell-input]]:cursor-text [&[data-unit]>[data-slot=cell-input]]:min-w-[1.5ch] [&[data-unit]>[data-slot=cell-input]]:w-auto [&[data-unit]>[data-slot=cell-input]]:flex-1 [&[data-unit]>[data-slot=cell-input]]:text-right",
    line: "inline-flex flex-wrap items-baseline gap-1.5",
    input:
      "size-full min-w-0 border-0 bg-transparent p-0 text-inherit [font:inherit] [font-style:inherit] [font-weight:inherit] [line-height:inherit] [text-align:inherit] placeholder:italic placeholder:text-ink-mute data-[empty]:placeholder:not-italic data-[empty]:placeholder:text-inherit data-[empty]:placeholder:opacity-100",
    unsettled:
      "underline decoration-wavy decoration-1 underline-offset-[3px] data-[state=drift]:decoration-[var(--pe-alarm)] data-[state=stale]:decoration-[var(--pe-caution)] data-[state=unverified]:decoration-[var(--pe-ink-mute)]",
    refusal:
      "inline-flex max-w-[36ch] cursor-pointer items-center overflow-hidden whitespace-nowrap text-ellipsis border-0 border-l-2 border-caution bg-[color-mix(in_srgb,var(--pe-caution)_12%,var(--pe-on))] px-[5px] t-small face-mono italic",
    acts: "absolute inset-y-px right-px z-[4] hidden items-center bg-[var(--dl-cell-fill,var(--pe-on))] [&>[data-slot=verdict]]:h-full [&>[data-slot=verdict]]:w-[calc(var(--item-h)-2px)] [&>[data-slot=verdict]]:p-0",
    ghost: "t-small face-mono whitespace-nowrap line-through decoration-1",
    foot: "mt-px block overflow-hidden whitespace-nowrap text-ellipsis t-small face-mono not-italic tracking-[0.02em] text-ink-2",
    citation: "underline decoration-solid decoration-line-2 decoration-1 underline-offset-2",
  },
  variants: {
    size: {
      card: {},
      row: {
        base: "block size-full min-h-(--item-h) overflow-hidden whitespace-nowrap text-ellipsis py-0 leading-(--item-h)",
        refusal: "absolute inset-y-px right-px z-[5] max-w-[75%]",
      },
    },
  },
  defaultVariants: { size: "card" },
});

import { focusQuiet } from "../../lib/utils";
import {
  cellFactsText,
  stagedBy,
  parseCell,
  readCell,
  readMeasuredText,
  type CellCommit,
  type CellOption,
  type CellRefusal,
  type CellTransition,
  type CellTransitionKind,
  type StateCellProps,
} from "./cell-state";
import { Check, ChevronDown, Undo2, X } from "lucide-react";
import { Command, type CommandItem } from "./command";
import { Popover, PopoverContent, PopoverTrigger } from "./popover";
import { TooltipHint } from "./tooltip";
import { handleCellProps, type HandleCellProps } from "./cell-handle";
export { useCellCollection, useCollectionCell, handleCellProps } from "./cell-handle";
export type { CellHandle, HandleCellProps } from "./cell-handle";

export {
  CELL_STATE_ORDER,
  cellFactsText,
  cellFromDraft,
  cellStateLabel,
  unitWord,
} from "./cell-state";
export type { CellCommit, CellRefusal, CellTransition, StateCellProps } from "./cell-state";

const VERDICT_ICON = { take: Check, unsuggest: X, clear: Undo2, undo: Undo2 } as const;

function CellVerdict({
  kind,
  children,
  ...props
}: { kind: CellTransitionKind } & Omit<React.ComponentProps<"button">, "className" | "title">) {
  const Icon = VERDICT_ICON[kind];
  return (
    <button
      type="button"
      data-slot="verdict"
      data-kind={kind}
      data-tone={kind === "take" ? "pea" : kind === "clear" ? "caution" : undefined}
      className={cn(
        "inline-flex h-(--item-h) cursor-pointer items-center justify-center gap-[3px] whitespace-nowrap border-0 bg-transparent px-1.5 t-small font-medium disabled:cursor-progress disabled:text-ink-2 [&>svg]:size-3 [&>svg]:shrink-0",
        kind !== "take" && kind !== "clear" && "text-ink",
      )}
      aria-label={children == null ? kind : undefined}
      {...props}
    >
      <Icon />
      {children}
    </button>
  );
}

/** Each kind's glyph, key and plain sentence. The caller's `reason` overrides the sentence. */
const TRANSITION: Record<CellTransitionKind, { key: string; says: string }> = {
  clear: { key: "u", says: "Clear the edit value" },
  take: { key: "a", says: "Keep the staged value and its sources" },
  unsuggest: { key: "d", says: "Deny the staged proposal" },
  undo: { key: "z", says: "Undo this cell edit" },
};

/**
 * A focused table cell's `a` / `d` / `u`, registered on the cell's own td so the chord beats the
 * table's type-to-edit (the hotkey stops propagation) and help lists them only while it is focused.
 * Inside the input the keys are text: single keys ignore inputs by default.
 */
function CellKeys({
  target,
  transitions,
  fire,
}: {
  target: HTMLElement;
  transitions: readonly CellTransition[];
  fire: (t: CellTransition) => void;
}) {
  useScopeKeys(
    transitions.map((t) => ({
      hotkey: TRANSITION[t.kind].key as "A",
      callback: () => fire(t),
      label: t.kind,
      says: t.reason ?? TRANSITION[t.kind].says,
    })),
    target,
  );
  return null;
}

/**
 * The element that owns a hosted cell's keyboard focus, provided by whatever hosts the cell:
 * Table hands each cell its td. Absent, the cell is its own host.
 */
/** The drawn empty value: a stated blank, as the band draws it. */
const EMPTY_MARK = "–";

/** The refusal's words for Pea, folded away under the person's sentence. */
const RefusalDetail = ({ detail }: { detail: string }) => (
  <details className="absolute top-full right-px z-[6] max-w-[60ch] bg-on t-small text-ink-2 [[data-slot=cell-line]>&]:static">
    <summary>detail</summary>
    <span>{detail}</span>
  </details>
);

export const CellHost = createContext<RefObject<HTMLElement | null> | null>(null);

export function StateCell(input: StateCellProps | HandleCellProps) {
  const paneValue = usePaneValue();
  const props =
    "cell" in input
      ? handleCellProps({ ...input, value: input.value ?? paneValue ?? undefined })
      : input;
  const { value, modelValue, capReason, grounding, confidence, note } = props;
  const read = readCell(props);
  const reviewed = read.unsettled === "drift" && props.reviewed !== undefined && modelValue != null;
  // An emptied value IS a value (F-J4-1): a staged "" draws the empty mark, never the
  // caller's placeholder, which would read as the old value still standing.
  const emptied = value === "" && props.stage === "edit";
  const shown = emptied ? EMPTY_MARK : value;
  // Refusal machinery lives here so hooks run unconditionally; it only ever fires on an
  // editable row-scale cell. A refused edit restores the input's value IMPERATIVELY (the same
  // move Escape makes) rather than re-keying it, so the DOM node — and anything holding a
  // reference to it — survives the refusal.
  const [refusal, setRefusal] = useState<CellRefusal | null>(null);
  const initial = useRef(typeof value === "string" ? value : "");
  initial.current = typeof value === "string" ? value : "";
  const editVersion = useRef(0);
  const submitted = useRef<string | null>(null);
  const priorValue = useRef(value);
  useEffect(
    () => () => {
      editVersion.current++;
    },
    [],
  );
  useEffect(() => {
    if (priorValue.current !== value) {
      editVersion.current++;
      submitted.current = null;
      priorValue.current = value;
      setRefusal(null);
    }
  }, [value]);

  // A transition in flight inerts every verb on the cell; its refusal rides the same note.
  const refusalNote = refusal ?? (props.refused != null ? { message: props.refused } : null);
  const [pending, startRun] = useTransition();
  useWork(pending, "applying cell change…");
  const transitions = props.transitions ?? [];
  const fire = (t: CellTransition) => {
    if (pending) return;
    startRun(async () => {
      const out = await t.run().catch((cause: unknown) => ({
        code: "failed",
        message: cause instanceof Error ? cause.message : String(cause),
      }));
      setRefusal(out ?? null);
    });
  };
  // The cell's keyboard host: whatever hosts the cell provides one (Table its td); a cell
  // hosted by nothing is its own host, focusable at any scale. Keys register only while it (or
  // its input) holds focus; Escape from the input hands focus back to it.
  const provided = useContext(CellHost);
  const rootRef = useRef<HTMLSpanElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [focusHost, setFocusHost] = useState<HTMLElement | null>(null);
  const hasTransitions = transitions.length > 0;
  const ownHost = provided == null && hasTransitions;
  const keyHost = () => provided?.current ?? (ownHost ? rootRef.current : null);
  useEffect(() => {
    const host = keyHost();
    if (!hasTransitions || !host) return;
    const on = () => setFocusHost(host);
    const off = (e: FocusEvent) => {
      if (!(e.relatedTarget instanceof Node) || !host.contains(e.relatedTarget)) setFocusHost(null);
    };
    host.addEventListener("focusin", on);
    host.addEventListener("focusout", off);
    if (host.contains(document.activeElement)) setFocusHost(host);
    return () => {
      host.removeEventListener("focusin", on);
      host.removeEventListener("focusout", off);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyHost reads refs, identified by these
  }, [hasTransitions, provided]);
  const keys =
    focusHost != null && hasTransitions ? (
      <CellKeys target={focusHost} transitions={transitions} fire={fire} />
    ) : null;

  const editable =
    (props.onCommit != null || props.measured != null) &&
    read.body !== "locked" &&
    typeof value === "string";
  const choosing = props.choice != null && read.body !== "locked";
  useEffect(() => {
    if (props.land !== undefined) {
      const target = editable ? inputRef.current : rootRef.current;
      if (target) land(target, { focus: true });
    }
  }, [props.land, editable]);
  // Locate is a click on the cell BODY when not editing; an editable cell's input swallows its
  // own clicks (the caret owns them), so the handler can sit on the wrapper unconditionally.
  const locate =
    props.onLocate != null
      ? (event: React.MouseEvent) => {
          if (event.target instanceof Element && event.target.closest("input,button") != null)
            return;
          props.onLocate?.();
        }
      : undefined;
  const slots = stateCellRecipe({
    size: props.scale ?? "card",
  });

  if (props.scale === "row") {
    const commit = (el: HTMLInputElement) => {
      const text = el.value;
      if (text === initial.current || text === submitted.current) return;
      submitted.current = text;
      const version = ++editVersion.current;
      let out = text;
      if (props.numeric != null) {
        const parsed = parseCell(text, props.numeric);
        if (typeof parsed !== "number") {
          submitted.current = null;
          el.value = initial.current; // restore the prior value, visibly
          setRefusal(parsed);
          return;
        }
        // Display precision must not change the value that reaches Work.
        out = String(parsed);
      }
      const settle = (refused: string | CellRefusal | null | void) => {
        if (version !== editVersion.current) return;
        // An accepted text stays submitted until the next keystroke (onChange clears it): the blur
        // that follows Enter must not commit the same text again, even after a synchronous commit.
        if (refused != null) {
          submitted.current = null;
          el.value = initial.current; // restore the drawn value, visibly
          setRefusal(typeof refused === "string" ? { message: refused } : refused);
        } else if (refusal != null) {
          setRefusal(null);
        }
      };
      const send = (refused: ReturnType<CellCommit>) => {
        if (refused instanceof Promise)
          startRun(async () => {
            try {
              settle(await refused);
            } catch (error) {
              settle({ message: error instanceof Error ? error.message : String(error) });
            }
          });
        else settle(refused);
      };
      // The measured kind: a bare number stages with the column's unit and calls nothing; anything
      // else is Revit's to read, and the typed text stays on screen until it answers.
      const measured = props.measured;
      if (measured != null) {
        const decided = readMeasuredText(out, measured.displayUnit);
        if (decided.kind === "refuse") {
          submitted.current = null;
          el.value = initial.current;
          setRefusal({ message: decided.reason });
        } else if (decided.kind === "set") send(measured.stage(decided.edit));
        else
          void measured.parse(decided.text).then((answer) => {
            if (version !== editVersion.current) return;
            if (answer == null) {
              submitted.current = null;
              el.value = initial.current; // a re-read cancelled it
              return;
            }
            if ("refusal" in answer) {
              submitted.current = null;
              el.value = initial.current;
              setRefusal({ message: answer.refusal });
            } else send(measured.stage(answer));
          });
        return;
      }
      send(props.onCommit?.(out));
    };
    return (
      <TooltipHint content={cellFactsText(props) ?? undefined}>
        <span
          {...reachProps()}
          ref={rootRef}
          tabIndex={props.land !== undefined && !editable ? -1 : ownHost ? 0 : undefined}
          data-slot="cell"
          className={slots.base()}
          data-scale="row"
          data-choice-cell={"cell" in input && input.options ? input.label : undefined}
          data-cell-owner={"cell" in input ? input.cell.owner.route : undefined}
          data-unit={props.unit != null ? "" : undefined}
          // The whole box is the input's: a press on the unit or padding focuses it, caret last.
          onMouseDown={
            editable
              ? (event) => {
                  const input = event.currentTarget.querySelector("input");
                  if (input == null || event.target === input) return;
                  if (event.target instanceof Element && event.target.closest("button") != null)
                    return;
                  event.preventDefault();
                  focusQuiet(input);
                  input.setSelectionRange(input.value.length, input.value.length);
                }
              : undefined
          }
          data-focus={focusHost != null ? "" : undefined}
          aria-busy={pending || undefined}
          onClick={locate}
          data-body={read.body ?? undefined}
          data-author={props.author}
          data-damage={props.damage || undefined}
          data-seam={read.seam ? "" : undefined}
          data-never={read.never ? "" : undefined}
          data-unsaved={
            read.unsaved === "pea"
              ? "pea"
              : read.unsaved === "human"
                ? "human"
                : read.unsaved === "unknown"
                  ? "unknown"
                  : undefined
          }
          data-locate={props.onLocate != null ? "" : undefined}
        >
          {choosing ? (
            <CellChoicePopover
              trigger={
                read.unsettled != null ? (
                  <span
                    data-slot="cell-sq"
                    className={slots.unsettled({ className: "min-w-0 truncate" })}
                    data-state={read.unsettled}
                  >
                    {shown}
                  </span>
                ) : (
                  shown
                )
              }
              triggerLabel={typeof props.value === "string" ? props.value : undefined}
              disabled={pending}
              options={props.choice!.options}
              current={props.choice!.current}
              onPick={(o) => {
                if (o.disabled || o.key === props.choice!.current) return;
                const settle = (refused: string | CellRefusal | null | void) =>
                  setRefusal(
                    refused == null
                      ? null
                      : typeof refused === "string"
                        ? { message: refused }
                        : refused,
                  );
                startRun(async () => {
                  try {
                    settle(await props.choice!.pick(o.key));
                  } catch (error) {
                    settle({ message: error instanceof Error ? error.message : String(error) });
                  }
                });
              }}
            />
          ) : editable ? (
            <input
              ref={inputRef}
              data-slot="cell-input"
              aria-label={"cell" in input ? input.label : undefined}
              key={initial.current}
              defaultValue={initial.current}
              placeholder={
                emptied || (props.unit != null && !props.placeholder)
                  ? EMPTY_MARK
                  : props.placeholder
              }
              data-empty={emptied ? "" : undefined}
              inputMode={props.numeric != null ? "decimal" : undefined}
              tabIndex={-1}
              className={
                read.unsettled != null
                  ? slots.unsettled({ className: slots.input() })
                  : slots.input()
              }
              data-state={read.unsettled ?? undefined}
              onChange={() => {
                editVersion.current++;
                submitted.current = null;
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  commit(e.currentTarget);
                  // No row that way: stay on this cell (its host), never drop focus to the page.
                  if (!props.onNavigate?.(e.shiftKey ? "up" : "down")) {
                    const host = keyHost();
                    if (host) focusQuiet(host);
                    else e.currentTarget.blur();
                  }
                } else if (e.key === "ArrowUp" || e.key === "ArrowDown") {
                  e.preventDefault();
                  commit(e.currentTarget);
                  props.onNavigate?.(e.key === "ArrowUp" ? "up" : "down");
                } else if (e.key === "Tab") {
                  commit(e.currentTarget);
                  if (props.onNavigate?.(e.shiftKey ? "left" : "right")) e.preventDefault();
                } else if (e.key === "Escape") {
                  editVersion.current++;
                  submitted.current = null;
                  e.currentTarget.value = initial.current;
                  // spreadsheet convention: Escape hands focus back to the cell, where a/d/u live
                  const host = keyHost();
                  if (host) focusQuiet(host);
                  else e.currentTarget.blur();
                }
              }}
              onBlur={(e) => commit(e.currentTarget)}
            />
          ) : read.unsettled != null ? (
            <span data-slot="cell-sq" className={slots.unsettled()} data-state={read.unsettled}>
              {shown}
            </span>
          ) : (
            shown
          )}
          {props.unit != null ? (
            <span
              data-slot="cell-unit"
              className="pointer-events-none flex-none t-small text-ink-mute"
            >
              <span data-slot="cell-unit-full">{props.unit.label}</span>
              <span data-slot="cell-unit-short" className="hidden" aria-hidden>
                {props.unit.short ?? props.unit.label}
              </span>
            </span>
          ) : null}
          {hasTransitions ? (
            <span data-slot="cell-acts" className={slots.acts()}>
              {transitions.map((t) => (
                <TooltipHint
                  content={`${t.reason ?? TRANSITION[t.kind].says} (${TRANSITION[t.kind].key})`}
                  key={t.kind}
                >
                  <CellVerdict
                    kind={t.kind}
                    disabled={pending}
                    tabIndex={-1}
                    // the verb must never take the caret from the input it overlays
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => fire(t)}
                  />
                </TooltipHint>
              ))}
            </span>
          ) : null}
          {keys}
          {refusalNote != null ? (
            <TooltipHint content={`${refusalNote.message} — click to dismiss`}>
              <button
                type="button"
                data-tone="caution"
                className={slots.refusal()}
                // "do not steal the caret": the note must never take focus from the input under it.
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => setRefusal(null)}
              >
                {refusalNote.message}
              </button>
            </TooltipHint>
          ) : null}
          {refusalNote?.detail ? <RefusalDetail detail={refusalNote.detail} /> : null}
        </span>
      </TooltipHint>
    );
  }

  // ONE footline, ranked and joined onto a single clamped line rather than stacked.
  const facts: React.ReactNode[] = [];
  if (props.damage) facts.push(props.damage);
  if (capReason != null) facts.push(capReason);
  // The author rides the one footline: a hoverless compact head still says who staged it.
  if (props.stage === "edit") facts.push(`staged by ${stagedBy(props.author)}`);
  if (note != null) facts.push(confidence != null ? `${confidence} confidence — ${note}` : note);
  // A low confidence with nothing else to say still has to say it; silence would read as high.
  else if (confidence === "low") facts.push("low confidence");
  if (grounding != null)
    facts.push(
      <span data-slot="cell-cite" className={slots.citation()} key="cite">
        {grounding.doc} p.{grounding.page}
      </span>,
    );

  // A constrained card-scale cell may not wrap or shrink its footline: it collapses to the row
  // scale's hover (`title` on the wrapper, `cellFactsText`, one ranking for both).
  const hoverFoot = props.foot === "hover";
  return (
    <TooltipHint content={hoverFoot ? (cellFactsText(props) ?? undefined) : undefined}>
      <span
        ref={rootRef}
        tabIndex={props.land !== undefined && !editable ? -1 : ownHost ? 0 : undefined}
        aria-busy={pending || undefined}
        data-cell-owner={"cell" in input ? input.cell.owner.route : undefined}
        onClick={locate}
      >
        <span data-slot="cell-line" className={slots.line()}>
          {reviewed ? (
            <span className="shrink-0 whitespace-nowrap text-ink-2">
              you reviewed <span className="face-mono text-ink">{props.reviewed ?? "—"}</span> ·
              Revit now{" "}
              <TooltipHint content="the value the model currently holds">
                <span data-tone="alarm" className={slots.ghost()}>
                  {modelValue}
                </span>
              </TooltipHint>{" "}
              · yours{" "}
            </span>
          ) : null}
          <span
            {...reachProps()}
            data-slot="cell"
            className={slots.base()}
            data-body={read.body ?? undefined}
            data-author={props.author}
            data-damage={props.damage || undefined}
            data-seam={read.seam ? "" : undefined}
            data-never={read.never ? "" : undefined}
            data-unsaved={
              read.unsaved === "pea"
                ? "pea"
                : read.unsaved === "human"
                  ? "human"
                  : read.unsaved === "unknown"
                    ? "unknown"
                    : undefined
            }
            data-locate={props.onLocate != null ? "" : undefined}
          >
            {read.unsettled != null ? (
              <span data-slot="cell-sq" className={slots.unsettled()} data-state={read.unsettled}>
                {shown}
              </span>
            ) : (
              shown
            )}
          </span>
          {!reviewed && read.unsettled === "drift" && modelValue != null ? (
            <TooltipHint content="the value the model currently holds">
              <span data-tone="alarm" className={slots.ghost()}>
                {modelValue}
              </span>
            </TooltipHint>
          ) : null}
          {transitions.map((t) => (
            <TooltipHint content={t.reason ?? TRANSITION[t.kind].says} key={t.kind}>
              <CellVerdict kind={t.kind} disabled={pending} onClick={() => fire(t)}>
                {t.kind}
              </CellVerdict>
            </TooltipHint>
          ))}
          {refusalNote != null ? (
            <TooltipHint content={`${refusalNote.message} — click to dismiss`}>
              <button
                type="button"
                data-tone="caution"
                className={slots.refusal()}
                onClick={() => setRefusal(null)}
              >
                {refusalNote.message}
              </button>
            </TooltipHint>
          ) : null}
          {refusalNote?.detail ? <RefusalDetail detail={refusalNote.detail} /> : null}
        </span>
        {keys}
        {facts.length > 0 && !hoverFoot ? (
          <span className={slots.foot()}>
            {facts.map((f, i) => (
              <span key={i}>
                {i > 0 ? " · " : null}
                {f}
              </span>
            ))}
          </span>
        ) : null}
      </span>
    </TooltipHint>
  );
}

function CellChoicePopover({
  trigger,
  triggerLabel,
  disabled,
  options,
  current,
  onPick,
}: {
  trigger: ReactNode;
  triggerLabel?: string;
  disabled?: boolean;
  options: readonly CellOption[];
  current?: string | null;
  onPick: (option: CellOption) => void;
}) {
  const [open, setOpen] = useState(false);
  type Item = CommandItem & { option: CellOption };
  const items: Item[] = options.map((o) => {
    const sub = o.disabled ?? o.description;
    return {
      value: o.key,
      option: o,
      label: o.label,
      keywords: o.description ? [o.description] : undefined,
      selected: o.key === current,
      ...(sub ? { sub, lines: 2 as const } : {}),
      ...(o.disabled ? { refusal: o.disabled } : {}),
    };
  });
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        disabled={disabled}
        aria-haspopup="listbox"
        aria-label={triggerLabel}
        className="inline-flex min-w-0 cursor-pointer items-center gap-1 t-small"
      >
        <span className="flex min-w-0 flex-1 items-center gap-1">{trigger}</span>
        <ChevronDown aria-hidden className="size-3 shrink-0 text-ink-2" />
      </PopoverTrigger>
      <PopoverContent
        aria-label="options"
        className="flex w-[min(20rem,var(--available-width))] flex-col overflow-hidden p-1"
      >
        <Command<Item>
          label="options"
          searchable={options.length > 7}
          autoFocus
          groups={[{ key: "options", label: "", items }]}
          empty="No options"
          onEscape={() => setOpen(false)}
          onPick={({ option }) => {
            onPick(option);
            setOpen(false);
          }}
        />
      </PopoverContent>
    </Popover>
  );
}

export type { CellCollection } from "./cell-handle";
