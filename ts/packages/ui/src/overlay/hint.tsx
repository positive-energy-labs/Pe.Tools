import { use, useId, type ReactNode, type Ref } from "react";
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

/** Hint on anything that cannot carry `interestfor` (SVG mark, cell, span). Needs `<HintHost/>`. No text, no hint. */
export const useHint = (t?: string | null) =>
  t ? { "data-hint": t, "aria-description": t, tabIndex: 0 } : {};

type Sourced = Event & { source: Element; newState?: string };
const el = (e: Event) => e.target as HTMLElement;

/**
 * The app's one hover controller, mounted once by the frame (inline; listeners attach when its tip
 * mounts). It opens `useHint` targets at the native 350/200 ms with hover grace, pins hover cards on
 * press (L183), and owns the still-pointer rule for every hint (L184): after a press a hint waits
 * for a real move or a key. Chrome 159 never re-fires a cancelled `interest`, so the next real move
 * opens that native hint from here.
 */
export const HintHost = () => (
  <>
    <Tip ref={host} />
    <span className="pointer-events-none fixed" />
  </>
);

// Module-level, so React runs it once per mount and its returned cleanup once per unmount.
function host(tip: HTMLSpanElement) {
  const [frame, ac] = [tip.nextElementSibling as HTMLElement, new AbortController()];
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
  // A cut text (`data-cut`: a list title, an outcome line) hints its whole text while it is cut.
  const under = (n: Element, c = n.closest?.<HTMLElement>("[data-cut]")) => (
    c && (c.scrollWidth > c.clientWidth ? (c.dataset.hint = c.innerText) : delete c.dataset.hint),
    n.closest?.("[data-hint]") ?? (muted?.contains(n) ? muted : shown?.contains(n) ? want : null)
  );
  const on: Record<string, (e: never) => unknown> = {
    pointerdown: () => ((still = true), aim(null)),
    keydown: () => (still = false),
    focusin: (e: FocusEvent) => still || aim(under(el(e))),
    focusout: () => aim(null),
    // No movement: the layout moved under a still pointer.
    pointermove: (e: PointerEvent, t = under(el(e))) =>
      (e.movementX || e.movementY) && ((still = false), (muted = t === muted ? t : null), aim(t)),
    interest: (e: Sourced) => still && (e.preventDefault(), (muted = e.source)),
    // A press on a hover card's trigger pins it; a second press unpins and closes it.
    command: (e: Sourced) =>
      e.source.matches("[interestfor][command=show-popover]") &&
      !el(e).toggleAttribute("data-pinned") &&
      (e.preventDefault(), el(e).hidePopover()),
    loseinterest: (e: Event) => el(e).hasAttribute("data-pinned") && e.preventDefault(),
    toggle: (e: Sourced) => e.newState === "closed" && el(e).removeAttribute("data-pinned"),
  };
  for (const [type, f] of Object.entries(on))
    document.addEventListener(type, f as EventListener, { capture: true, signal: ac.signal });
  return () => (clearTimeout(timer), ac.abort());
}
