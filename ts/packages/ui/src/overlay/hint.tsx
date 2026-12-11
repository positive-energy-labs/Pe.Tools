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
  const frame = tip.nextElementSibling as HTMLElement;
  const ac = new AbortController();
  let want: Element | null = null;
  let muted: Element | null = null;
  let still = false;
  let timer = 0;
  let shown: HTMLElement | null = null;

  const aim = (target: Element | null) => {
    if (target === want) return;
    want = target;
    clearTimeout(timer);
    timer = 0;
    const delay = !target ? 200 : document.querySelector("[popover=hint]:popover-open") ? 0 : 350;
    timer = window.setTimeout(() => {
      shown?.hidePopover();
      const text = target?.getAttribute("data-hint");
      const interestId = target?.getAttribute("interestfor");
      shown = text ? tip : interestId ? document.getElementById(interestId) : null;
      if (!target || !shown) return;
      // showPopover({source}) throws for SVG and anchor-name on <g> is ignored (spike row 2)
      const rect = target.getBoundingClientRect();
      frame.style.left = `${rect.x}px`;
      frame.style.top = `${rect.y}px`;
      frame.style.width = `${rect.width}px`;
      frame.style.height = `${rect.height}px`;
      tip.textContent = text ?? "";
      shown.showPopover({ source: target instanceof HTMLElement ? target : frame });
    }, delay);
  };

  // A cut text (`data-cut`: a list title, an outcome line) hints its whole text while it is cut.
  const under = (node: Element) => {
    const cut = node.closest?.<HTMLElement>("[data-cut]");
    if (cut) {
      if (cut.scrollWidth > cut.clientWidth) {
        cut.dataset.hint = cut.innerText;
      } else {
        delete cut.dataset.hint;
      }
    }
    const hint = node.closest?.("[data-hint]");
    if (hint) return hint;
    if (muted?.contains(node)) return muted;
    if (shown?.contains(node)) return want;
    return null;
  };

  const on: Record<string, (e: never) => void> = {
    pointerdown: () => {
      still = true;
      aim(null);
    },
    keydown: () => {
      still = false;
    },
    focusin: (e: FocusEvent) => {
      if (!still) {
        aim(under(el(e)));
      }
    },
    focusout: () => {
      aim(null);
    },
    // No movement: the layout moved under a still pointer.
    pointermove: (e: PointerEvent) => {
      if (!e.movementX && !e.movementY) return;
      const target = under(el(e));
      still = false;
      muted = target === muted ? target : null;
      aim(target);
    },
    interest: (e: Sourced) => {
      if (!still) return;
      e.preventDefault();
      muted = e.source;
    },
    // A press on a hover card's trigger pins it; a second press unpins and closes it.
    command: (e: Sourced) => {
      if (!e.source.matches("[interestfor][command=show-popover]")) return;
      const target = el(e);
      if (!target.toggleAttribute("data-pinned")) {
        e.preventDefault();
        target.hidePopover();
      }
    },
    loseinterest: (e: Event) => {
      if (el(e).hasAttribute("data-pinned")) {
        e.preventDefault();
      }
    },
    toggle: (e: Sourced) => {
      if (e.newState === "closed") {
        el(e).removeAttribute("data-pinned");
      }
    },
  };

  for (const [type, listener] of Object.entries(on)) {
    document.addEventListener(type, listener as EventListener, {
      capture: true,
      signal: ac.signal,
    });
  }
  return () => {
    clearTimeout(timer);
    ac.abort();
  };
}
