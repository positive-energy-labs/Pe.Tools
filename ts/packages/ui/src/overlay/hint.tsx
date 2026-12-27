import { use, useId, type ReactNode, type Ref } from "react";
import { OverlayContext, face } from "./popover.tsx";

const Tip = (p: { id?: string; ref?: Ref<HTMLSpanElement>; parent?: string; text?: string }) => (
  <span
    {...{ id: p.id, ref: p.ref, popover: "hint", role: "tooltip" }}
    className={`${face} px-1.5 text-small`}
    style={{ positionAnchor: p.parent, positionArea: p.parent ? "inline-end" : "block-end" }}
  >
    {p.text}
  </span>
);

export function Hint(p: { text: string; trigger: (t: { interestfor: string }) => ReactNode }) {
  const [id, at] = [useId(), use(OverlayContext)];
  return (
    <>
      {p.trigger({ interestfor: id })}
      <Tip id={id} text={p.text} parent={at && !at.subject ? at.name : undefined} />
    </>
  );
}

export const useHint = (t?: string | null) =>
  t ? { "data-hint": t, "aria-description": t, tabIndex: 0 } : {};

type Sourced = Event & { source: Element; newState?: string };
const el = (e: Event) => e.target as HTMLElement;

export const HintHost = () => (
  <>
    <Tip ref={host} />
    <span className="pointer-events-none fixed" />
  </>
);

function host(tip: HTMLSpanElement) {
  const frame = tip.nextElementSibling as HTMLElement;
  const ac = new AbortController();
  let want: Element | null = null;
  let muted: Element | null = null;
  let still = false;
  let timer = 0;
  let shown: HTMLElement | null = null;
  let over: Element | null = null;
  const takes = (from: Element) => (from.matches(":hover") && from.contains(over) ? "" : "none");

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
      const rect = target.getBoundingClientRect();
      frame.style.left = `${rect.x}px`;
      frame.style.top = `${rect.y}px`;
      frame.style.width = `${rect.width}px`;
      frame.style.height = `${rect.height}px`;
      tip.textContent = text ?? "";
      shown.style.pointerEvents = takes(target);
      shown.showPopover({ source: target instanceof HTMLElement ? target : frame });
    }, delay);
  };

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
    pointermove: (e: PointerEvent) => {
      if (!e.movementX && !e.movementY) return;
      over = el(e);
      const native = over.closest("[interestfor]")?.getAttribute("interestfor");
      if (native) document.getElementById(native)!.style.pointerEvents = "";
      if (shown && want?.contains(over)) shown.style.pointerEvents = "";
      const target = under(over);
      still = false;
      muted = target === muted ? target : null;
      aim(target);
    },
    interest: (e: Sourced) => {
      if (el(e).popover === "hint") el(e).style.pointerEvents = takes(e.source);
      if (!still) return;
      e.preventDefault();
      muted = e.source;
    },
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
