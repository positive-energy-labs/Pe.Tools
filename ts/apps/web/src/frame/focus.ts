import { useEffect, useLayoutEffect } from "react";

/** Keyboard focus across a re-arrangement. A fold swaps a pane for its rail, and compact moves the
 * band's controls, so the focused control can leave the page. Focus then goes to its counterpart
 * instead of falling to the body. One focus listener serves every frame. */
type Focused = Readonly<{ el: HTMLElement; tag: string; label: string | null; within: string[] }>;
let last: Focused | null = null;
let listening = false;

function remember(event: FocusEvent) {
  const el = event.target;
  if (!(el instanceof HTMLElement)) return;
  const within: string[] = [];
  for (let node = el.parentElement; node; node = node.parentElement) {
    const label = node.getAttribute("aria-label");
    if (label) within.push(label);
  }
  last = { el, tag: el.tagName, label: el.getAttribute("aria-label"), within };
}

// jsdom has no `checkVisibility`; there a connected element counts as shown.
const shown = (el: Element | null | undefined): el is HTMLElement =>
  el instanceof HTMLElement && el.isConnected && (el.checkVisibility?.() ?? true);
const labelled = (selector: string, label: string) =>
  [...document.querySelectorAll<HTMLElement>(`${selector}[aria-label]`)].find(
    (el) => el.getAttribute("aria-label") === label && shown(el),
  );
const FOCUSABLE = "button, [href], input, select, textarea, [tabindex]:not([tabindex='-1'])";

/** Nearest first: a rail's pane once it opens, the pane's rail once it folds, the same control in
 * the nearest container that is still shown, or else that container's first control. */
function counterpart({ tag, label, within }: Focused): HTMLElement | undefined {
  const pane = label?.match(/^Expand (.+)$/)?.[1];
  if (pane) {
    const opened = labelled("[data-pane-id]", pane);
    if (opened) return opened;
  }
  for (const name of within) {
    const rail = labelled("button", `Expand ${name}`);
    if (rail) return rail;
    const container = labelled("*", name);
    if (!container) continue;
    const controls = [...container.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(shown);
    return (
      controls.find((el) => el.tagName === tag && el.getAttribute("aria-label") === label) ??
      controls[0]
    );
  }
  return label ? labelled(tag, label) : undefined;
}

export function useKeepFocus(arrangement: string) {
  useEffect(() => {
    if (listening) return;
    listening = true;
    document.addEventListener("focusin", remember);
  }, []);
  useLayoutEffect(() => {
    const prior = last;
    if (!prior) return;
    // A hidden Activity drops focus only at the browser's later focus fixup, so a hidden active
    // element counts as already lost.
    const frame = requestAnimationFrame(() => {
      const active = document.activeElement;
      const lost = !active || active === document.body || (active === prior.el && !shown(active));
      if (!lost || shown(prior.el)) return;
      counterpart(prior)?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [arrangement]);
}
