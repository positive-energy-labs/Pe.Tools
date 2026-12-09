import { use, useEffect, useId, useRef, type ReactNode, type Ref } from "react";
import { OverlayContext, face } from "./popover.tsx";

/** The one hint face. Inside an overlay it anchors to the parent box and opens clear of it (L98). */
const Tip = (p: { id?: string; ref?: Ref<HTMLSpanElement>; parent?: string; text?: string }) => (
  <span
    {...{ id: p.id, ref: p.ref, popover: "hint", role: "tooltip" }}
    className={`${face} px-1.5 text-small`}
    style={{ positionAnchor: p.parent, positionArea: p.parent ? "inline-end" : "block-end" }}
  >
    {p.text}
  </span>
);

/** Hint on a `<button>`/`<a>`: native `interestfor`, delays in CSS. A short word, never a sentence. */
export function Hint(p: { text: string; trigger: (t: { interestfor: string }) => ReactNode }) {
  const [id, at] = [useId(), use(OverlayContext)];
  return (
    <>
      {p.trigger({ interestfor: id })}
      <Tip id={id} text={p.text} parent={at && !at.subject ? at.name : undefined} />
    </>
  );
}

/** Hint on anything that cannot carry `interestfor` (SVG mark, cell, span). Needs `<HintHost/>`. */
export const useHint = (text: string) => ({ "data-hint": text, tabIndex: 0 as const });

type Sourced = Event & { source: Element; command?: string; newState?: string };
const el = (e: Event) => e.target as HTMLElement;

/**
 * The app's one hover controller, mounted once by the frame (inline; listeners attach in an effect).
 * It opens `useHint` targets at the native 350/200 ms with hover grace, pins hover cards on press
 * (L183), and owns the still-pointer rule for every hint (L184): after a press a hint waits for a
 * real move or a key. Chrome 159 never re-fires a cancelled `interest`, so the next real move opens
 * that native hint from here.
 */
export function HintHost() {
  const [tipRef, frameRef] = [useRef<HTMLSpanElement>(null), useRef<HTMLSpanElement>(null)];
  useEffect(() => {
    const [tip, frame, ac] = [tipRef.current!, frameRef.current!, new AbortController()];
    let [want, muted, still, timer] = [null as Element | null, null as Element | null, false, 0];
    let shown: HTMLElement | null = null;
    const aim = (t: Element | null) => {
      if (t === want) return;
      [want, timer] = [t, (clearTimeout(timer), 0)];
      const delay = !t ? 200 : document.querySelector("[popover=hint]:popover-open") ? 0 : 350;
      timer = window.setTimeout(() => {
        shown?.hidePopover();
        const text = t?.getAttribute("data-hint");
        shown = text ? tip : t && document.getElementById(t.getAttribute("interestfor")!);
        if (!t || !shown) return;
        // showPopover({source}) throws for SVG and anchor-name on <g> is ignored (spike row 2)
        const r = t.getBoundingClientRect();
        frame.style.cssText = `left:${r.x}px;top:${r.y}px;width:${r.width}px;height:${r.height}px`;
        tip.textContent = text ?? "";
        shown.showPopover({ source: t instanceof HTMLElement ? t : frame });
      }, delay);
    };
    const under = (n: Element) =>
      n.closest?.("[data-hint]") ?? (muted?.contains(n) ? muted : shown?.contains(n) ? want : null);
    const on: Record<string, (e: never) => unknown> = {
      pointerdown: () => ((still = true), aim(null)),
      keydown: () => (still = false),
      focusin: (e: FocusEvent) => still || aim(under(el(e))),
      focusout: () => aim(null),
      pointerout: (e: PointerEvent) => e.relatedTarget || aim(null),
      pointermove: (e: PointerEvent) => {
        if (!e.movementX && !e.movementY) return; // layout moved under a still pointer
        const t = under(el(e));
        [still, muted] = [false, t === muted ? muted : null];
        aim(t);
      },
      interest: (e: Sourced) => still && (e.preventDefault(), (muted = e.source)),
      command: (e: Sourced) => {
        if (e.command !== "show-popover" || !e.source.hasAttribute("interestfor")) return;
        if (el(e).dataset.pinned === undefined) return (el(e).dataset.pinned = "");
        e.preventDefault();
        el(e).hidePopover();
      },
      loseinterest: (e: Event) => el(e).dataset.pinned !== undefined && e.preventDefault(),
      toggle: (e: Sourced) => e.newState === "closed" && delete el(e).dataset.pinned,
    };
    for (const [type, f] of Object.entries(on))
      document.addEventListener(type, f as EventListener, { capture: true, signal: ac.signal });
    return () => (clearTimeout(timer), ac.abort());
  }, []);
  return (
    <>
      <Tip ref={tipRef} />
      <span ref={frameRef} className="pointer-events-none fixed" />
    </>
  );
}
