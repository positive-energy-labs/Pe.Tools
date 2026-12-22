import { useEffect, useLayoutEffect } from "react";

type Focused = Readonly<{
  el: HTMLElement;
  tag: string;
  label: string | null;
  expands: string | null;
  within: Ancestor[];
}>;
type Ancestor = Readonly<{ selector: string; id: string | null }>;
let last: Focused | null = null;
let listening = false;

const byId = (id: string) =>
  `[data-pane-id=${JSON.stringify(id)}], [data-layout-split=${JSON.stringify(id)}]`;
function identity(node: Element): Ancestor | null {
  const id = node.getAttribute("data-pane-id") ?? node.getAttribute("data-layout-split");
  if (id) return { selector: byId(id), id };
  const label = node.getAttribute("aria-label");
  return label ? { selector: `[aria-label=${JSON.stringify(label)}]`, id: null } : null;
}

function remember(event: FocusEvent) {
  const el = event.target;
  if (!(el instanceof HTMLElement)) return;
  const within: Ancestor[] = [];
  for (let node = el.parentElement; node; node = node.parentElement) {
    const ancestor = identity(node);
    if (ancestor) within.push(ancestor);
  }
  const label = el.getAttribute("aria-label");
  last = { el, tag: el.tagName, label, expands: el.getAttribute("data-expands"), within };
}

const shown = (el: Element | null | undefined): el is HTMLElement =>
  el instanceof HTMLElement && el.isConnected && (el.checkVisibility?.() ?? true);
const find = (selector: string) =>
  [...document.querySelectorAll<HTMLElement>(selector)].find(shown);
const FOCUSABLE = "button, [href], input, select, textarea, [tabindex]:not([tabindex='-1'])";
const enter = (el: HTMLElement | undefined) =>
  el?.hasAttribute("data-layout-split")
    ? [...el.querySelectorAll<HTMLElement>("[data-pane-id]")].find(shown)
    : el;

function counterpart({ tag, label, expands, within }: Focused): HTMLElement | undefined {
  const opened = expands ? enter(find(byId(expands))) : undefined;
  if (opened) return opened;
  for (const { selector, id } of within) {
    const expander = id ? find(`[data-expands=${JSON.stringify(id)}]`) : undefined;
    if (expander) return expander;
    const container = find(selector);
    if (!container) continue;
    const controls = [...container.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(shown);
    return (
      controls.find((el) => el.tagName === tag && el.getAttribute("aria-label") === label) ??
      controls[0]
    );
  }
  return label ? find(`${tag}[aria-label=${JSON.stringify(label)}]`) : undefined;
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
    const frame = requestAnimationFrame(() => {
      const active = document.activeElement;
      const lost = !active || active === document.body || (active === prior.el && !shown(active));
      if (!lost || shown(prior.el)) return;
      counterpart(prior)?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [arrangement]);
}
