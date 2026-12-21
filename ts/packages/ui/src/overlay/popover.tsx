import { cloneElement, createContext, use, useId } from "react";
import type { ReactElement, ReactNode, Ref, ToggleEvent } from "react";

export const OverlayContext = createContext<{ name: string; subject: boolean } | null>(null);
const useAnchorName = () => `--pe${useId()}`;

export const face =
  "text-ink bg-(--page) rounded-(--radius) shadow-(--shadow-float) inset-auto min-w-min [position-area:block-end_span-inline-end] [position-try-fallbacks:flip-block,flip-inline,flip-block_flip-inline] max-h-full [min-block-size:calc-size(max-content,min(size,50dvh))] overscroll-contain";

const mid = (el: Element, r = el.getBoundingClientRect()) => r.top + r.bottom;
const flip = ({ target: t, newState: n, nativeEvent: e }: ToggleEvent, el = t as Element) =>
  n === "open" && el.toggleAttribute("data-flipped", !!e.source && mid(el) < mid(e.source));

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

const survivor = (t = document.activeElement as HTMLElement | null): HTMLElement | null => {
  const held = t?.closest("[popover]:not([popover=manual])");
  return held ? survivor(document.querySelector(`[commandfor="${held.id}"]`)) : t;
};

const FIRST = "input,select,textarea,dialog:not(:has(input,select,textarea)) button";
const first = (d: Element) => d.querySelector<HTMLElement>(FIRST)?.focus({ preventScroll: true });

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

export function Subject(p: { children: ReactElement<{ style?: object }> }) {
  const name = useAnchorName();
  return (
    <OverlayContext value={{ name, subject: true }}>
      {cloneElement(p.children, { style: { ...p.children.props.style, anchorName: name } })}
    </OverlayContext>
  );
}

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
