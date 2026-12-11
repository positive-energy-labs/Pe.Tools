import { cloneElement, createContext, use, useId } from "react";
import type { ReactElement, ReactNode, Ref, ToggleEvent } from "react";

/** The box overlays inside it anchor to: a subject (row, bar, frame) or a parent overlay. */
export const OverlayContext = createContext<{ name: string; subject: boolean } | null>(null);
/** React 19.2 ids (`_r_0_`) are valid dashed-ident characters. */
const useAnchorName = () => `--pe${useId()}`;

/** The one floating face: ground's paint, and placement that flips before it shrinks (#1, L99). */
export const face =
  "text-ink bg-(--page) rounded-(--radius) shadow-(--shadow-float) inset-auto min-w-min [position-area:block-end_span-inline-end] [position-try-fallbacks:flip-block,flip-inline,flip-block_flip-inline] max-h-full [min-block-size:calc-size(max-content,min(size,50dvh))] overscroll-contain";

const mid = (el: Element, r = el.getBoundingClientRect()) => r.top + r.bottom;
/** A box that opened with its middle above its source's opened flipped (#5): its rows reverse.
 * It measures the event's target: React hands a nested popover's toggle to its parent too. */
const flip = ({ target: t, newState: n, nativeEvent: e }: ToggleEvent, el = t as Element) =>
  n === "open" && el.toggleAttribute("data-flipped", !!e.source && mid(el) < mid(e.source));

/**
 * Package-internal native popover used by `@pe/ui/list` (`Menu`) and `@pe/ui/write` (`Button` plan
 * review, `Cell` picker). Public `Popover` is owned solely by `@pe/ui/tactile` (ADR 0070).
 */
export function Popover(p: {
  id?: string;
  label: string;
  trigger: (t: { commandfor: string; command: string; interestfor?: string }) => ReactNode;
  onToggle?: (open: boolean) => void;
  children: ReactNode;
}) {
  const [auto, name, at] = [useId(), useAnchorName(), use(OverlayContext)];
  const [id, subject] = [p.id ?? auto, at?.subject ? at.name : undefined];
  const area = subject ? "inline-end span-block-end" : "block-end span-inline-end";
  return (
    <>
      {p.trigger({ commandfor: id, command: "toggle-popover" })}
      <div
        {...{ id, role: "dialog", "aria-label": p.label, popover: "auto" }}
        className={`${face} flex-col open:flex data-flipped:flex-col-reverse`}
        style={{ anchorName: name, positionAnchor: subject, positionArea: area }}
        onToggle={(e) => (flip(e), p.onToggle?.(e.newState === "open"))}
      >
        <OverlayContext value={{ name, subject: false }}>{p.children}</OverlayContext>
      </div>
    </>
  );
}

/** True while a light-dismiss popover or modal is open, so the frame's Escape yields (#18). Hints
 * never count: a stray hint must not cost the frame's Escape a second press. */
export const overlayOpen = () =>
  !!document.querySelector(":popover-open:not([popover=manual],[popover=hint]), dialog:modal");

/** `t`, or the trigger of the outermost light-dismiss popover holding it, which showModal closes. */
const survivor = (t = document.activeElement as HTMLElement | null): HTMLElement | null => {
  const held = t?.closest("[popover]:not([popover=manual])");
  return held ? survivor(document.querySelector(`[commandfor="${held.id}"]`)) : t;
};

/** A dialog opens on its first field, else on its first button (B14); never on a scroller. */
const FIRST = "input,select,textarea,dialog:not(:has(input,select,textarea)) button";
const first = (d: Element) => d.querySelector<HTMLElement>(FIRST)?.focus({ preventScroll: true });

/**
 * Package-internal native modal dialog used by `@pe/ui/list` (`Palette`). Public `Dialog` is owned
 * solely by `@pe/ui/tactile` (ADR 0070).
 */
export function Dialog(p: {
  id: string;
  heading: string;
  dismiss?: "any" | "closerequest" | "none";
  onClose?: (returnValue: string) => void;
  children: ReactNode;
}) {
  return (
    <dialog
      {...{ id: p.id, closedby: p.dismiss, "aria-label": p.heading }}
      ref={(d) => {
        // One-owner rule (COHESION 9), not a safety fix: Chrome 159 keeps a nested dialog working.
        if (import.meta.env.DEV && d?.parentElement?.closest("[popover]"))
          throw new Error(`Dialog #${p.id} renders inside a [popover]; declare it at pane level.`);
      }}
      className="m-auto text-ink bg-(--page) rounded-(--radius) shadow-(--shadow-modal) grid-cols-1 gap-gutter p-gutter max-w-128 overflow-x-hidden overscroll-contain open:grid backdrop:overscroll-contain"
      onBeforeToggle={(e) => e.newState === "open" && survivor()?.focus()}
      onToggle={(e) => e.newState === "open" && first(e.currentTarget)}
      onClose={(e) => p.onClose?.(e.currentTarget.returnValue)}
    >
      <h1 className="text-title font-strong">{p.heading}</h1>
      {p.children}
    </dialog>
  );
}

/**
 * The thing overlays inside it are about (#4). Wraps exactly one element and names it as their
 * anchor, so they open beside it, never at the pointer. A context menu passes that element as `source`.
 */
export function Subject(p: { children: ReactElement<{ style?: object }> }) {
  const name = useAnchorName();
  return (
    <OverlayContext value={{ name, subject: true }}>
      {cloneElement(p.children, { style: { ...p.children.props.style, anchorName: name } })}
    </OverlayContext>
  );
}

/**
 * An anchor-only, pointer-transparent box for a subject with no element of its own (a projected
 * picture selection), in the positioned field's px. Overlays render inside it and stay interactive;
 * with no box nothing renders. Its element serves as a context menu's `source` through `ref`.
 */
export function SubjectFrame(p: {
  box: { x: number; y: number; w: number; h: number } | null;
  ref?: Ref<HTMLSpanElement>;
  children?: ReactNode;
}) {
  const { x: left, y: top, w: width, h: height } = p.box ?? {};
  const frame = "pointer-events-none absolute *:pointer-events-auto";
  return (
    <Subject>
      <span ref={p.ref} hidden={!p.box} className={frame} style={{ left, top, width, height }}>
        {p.children}
      </span>
    </Subject>
  );
}
