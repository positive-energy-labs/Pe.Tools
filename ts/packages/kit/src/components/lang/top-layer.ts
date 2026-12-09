/** The one native top-layer seam under Popover, HoverCard and Tooltip: vetoable open state, CSS
 * anchor placement that grows out of the trigger's edge, and presence that outlives the exit motion. */
import {
  cloneElement,
  createElement,
  isValidElement,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentProps,
  type CSSProperties,
  type ReactElement,
  type Ref,
  type RefObject,
} from "react";
import { cn } from "../../lib/utils";

export type Side = "top" | "bottom" | "left" | "right";
export type Align = "start" | "center" | "end";
export type OverlayChangeReason =
  | "trigger-press"
  | "trigger-hover"
  | "outside-press"
  | "escape-key"
  | "focus-out"
  | "sibling-open"
  | "programmatic";

export interface OverlayChangeDetails {
  reason: OverlayChangeReason;
  event?: Event;
  trigger?: Element | null;
  cancel: () => void;
  readonly isCanceled: boolean;
}

export function changeDetails(
  reason: OverlayChangeReason,
  event?: Event,
  trigger?: Element | null,
): OverlayChangeDetails {
  let canceled = false;
  return {
    reason,
    event,
    trigger,
    cancel: () => void (canceled = true),
    get isCanceled() {
      return canceled;
    },
  };
}

/** Controlled-or-own open state; `onOpenChange` may veto any change. One timer serves hover delays. */
export function useOpenState(
  controlled: boolean | undefined,
  defaultOpen: boolean,
  onOpenChange: ((open: boolean, details: OverlayChangeDetails) => void) | undefined,
  trigger: RefObject<Element | null>,
) {
  const [own, setOwn] = useState(defaultOpen);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const cancel = () => clearTimeout(timer.current);
  useEffect(() => cancel, []);
  const request = (next: boolean, reason: OverlayChangeReason, event?: Event) => {
    cancel();
    const details = changeDetails(reason, event, trigger.current);
    onOpenChange?.(next, details);
    if (details.isCanceled) return false;
    if (controlled === undefined) setOwn(next);
    return true;
  };
  const later = (ms: number, run: () => void) => {
    cancel();
    timer.current = setTimeout(run, ms);
  };
  return { open: controlled ?? own, request, later, cancel };
}

/** Pointer or focus still rests on one of these, so a hover close waits. */
export const lingering = (...els: (Element | null | undefined)[]) =>
  els.some((el) => el?.matches(":hover, :focus-within"));

const AREA: Record<Side, string> = {
  bottom: "block-end",
  top: "block-start",
  right: "inline-end",
  left: "inline-start",
};
const FACING: Record<Side, string> = { bottom: "top", top: "bottom", right: "left", left: "right" };
const GAP: Record<Side, string> = {
  bottom: "marginBlockStart",
  top: "marginBlockEnd",
  right: "marginInlineStart",
  left: "marginInlineEnd",
};
const NUDGE: Record<Side, string> = {
  bottom: "0 -4px",
  top: "0 4px",
  right: "-4px 0",
  left: "4px 0",
};

/** CSS anchor placement: `side` of the anchor, `align`ed along it, `offset` px clear, flipping when
 * cramped. Motion (base.css) scales and slides out of the edge that faces the anchor. */
export function anchorStyle(side: Side, align: Align, offset: number): CSSProperties {
  const block = side === "top" || side === "bottom";
  const cross =
    align === "center"
      ? "center"
      : (block ? ["left", "right"] : ["top", "bottom"])[+(align === "end")];
  const span =
    align === "center"
      ? ""
      : ` span-${block ? "inline" : "block"}-${align === "start" ? "end" : "start"}`;
  return {
    position: "fixed",
    inset: "auto",
    margin: 0,
    [GAP[side]]: offset,
    positionArea: AREA[side] + span,
    positionTryFallbacks: "flip-block, flip-inline, flip-block flip-inline",
    transformOrigin: block ? `${FACING[side]} ${cross}` : `${cross} ${FACING[side]}`,
    "--pe-from": NUDGE[side],
  } as CSSProperties;
}

/** Shows `ref` in the top layer against `source` while open, reports native toggles, and keeps the
 * element mounted until its exit transition settles. Returns whether to render it. */
export function useTopLayer(
  ref: RefObject<HTMLElement | null>,
  open: boolean,
  source: () => Element | null,
  onToggle?: (open: boolean, event: Event) => void,
): boolean {
  const [present, setPresent] = useState(open);
  if (open && !present) setPresent(true);
  const toggledRef = useRef(onToggle);
  toggledRef.current = onToggle;
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (!el.showPopover) return void (open || setPresent(false)); // no top layer (jsdom)
    const toggled = (e: Event) => toggledRef.current?.((e as ToggleEvent).newState === "open", e);
    el.addEventListener("toggle", toggled);
    const shown = el.matches(":popover-open");
    let live = true;
    if (open && !shown) {
      // `source` makes the trigger the implicit anchor that `position-area` resolves against.
      try {
        el.showPopover({ source: (source() as HTMLElement | null) ?? undefined });
      } catch {
        el.showPopover();
      }
    } else if (!open) {
      if (shown) el.hidePopover();
      const exits = el.getAnimations?.() ?? [];
      if (exits.length === 0) setPresent(false);
      else
        void Promise.allSettled(exits.map((a) => a.finished)).then(() => live && setPresent(false));
    }
    return () => {
      live = false;
      el.removeEventListener("toggle", toggled);
    };
  }, [open, present]);
  return open || present;
}

export function mergeRefs<T>(...refs: (Ref<T> | undefined)[]) {
  return (node: T | null) => {
    for (const r of refs) {
      if (typeof r === "function") r(node);
      else if (r) r.current = node;
    }
  };
}

/** A trigger: the `render` element (or a plain button) wearing `props`; handlers chain, refs merge. */
export function slot(
  render: ReactElement<Record<string, unknown>> | undefined,
  props: Record<string, unknown>,
) {
  if (!isValidElement<Record<string, unknown>>(render))
    return createElement("button", { type: "button", ...props } as ComponentProps<"button">);
  const own = render.props;
  const out: Record<string, unknown> = { ...props, ...own };
  out.className = cn(props.className as string, own.className as string) || undefined;
  out.ref = mergeRefs(props.ref as Ref<unknown>, own.ref as Ref<unknown>);
  for (const [key, fn] of Object.entries(props))
    if (key.startsWith("on") && typeof fn === "function" && typeof own[key] === "function")
      out[key] = (e: unknown) => {
        (own[key] as (e: unknown) => void)(e);
        (fn as (e: unknown) => void)(e);
      };
  out.children = own.children ?? props.children;
  return cloneElement(render, out);
}
