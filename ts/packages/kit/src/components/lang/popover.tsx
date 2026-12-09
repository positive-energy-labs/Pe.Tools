import { RegistryContext } from "@effect/atom-react";
import {
  cloneElement,
  createContext,
  isValidElement,
  use,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentProps,
  type CSSProperties,
  type ReactElement,
  type ReactNode,
  type Ref,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { AttentionDocument, picture } from "./attention";
import { cn, focusQuiet } from "../../lib/utils";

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

export interface VirtualAnchor {
  contextElement?: Element | null;
  getBoundingClientRect(): DOMRect;
}

export type AnchorInput =
  | Element
  | RefObject<Element | null>
  | VirtualAnchor
  | (() => Element | VirtualAnchor | null)
  | null;

type SubjectSource = DOMRect | RefObject<Element | null> | (() => DOMRect | null) | null;
type Interaction = "keyboard" | "pointer" | "programmatic";

const SubjectBoxCtx = createContext<SubjectSource>(null);
const SideCtx = createContext<Side>("bottom");

export const SubjectBox = ({ box, children }: { box: SubjectSource; children: ReactNode }) => (
  <SubjectBoxCtx value={box}>{children}</SubjectBoxCtx>
);
export const usePopoverSide = (): Side => use(SideCtx);

/** Pick the half-plane away from `subject` and clearance needed to stay disjoint from it (I5). */
export function sideAwayFrom(a: DOMRect, s: DOMRect): { side: Side; clearance: number } {
  const gaps: readonly [Side, number][] = [
    ["bottom", a.top - s.bottom],
    ["top", s.top - a.bottom],
    ["right", a.left - s.right],
    ["left", s.left - a.right],
  ];
  const best = gaps.reduce((x, y) => (y[1] > x[1] ? y : x));
  let side: Side;
  if (best[1] >= 0) {
    side = best[0];
  } else {
    const dx = (a.left + a.right) / 2 - (s.left + s.right) / 2;
    const dy = (a.top + a.bottom) / 2 - (s.top + s.bottom) / 2;
    side = Math.abs(dy) >= Math.abs(dx) ? (dy < 0 ? "top" : "bottom") : dx < 0 ? "left" : "right";
  }
  const clearance =
    side === "top"
      ? a.top - s.top
      : side === "bottom"
        ? s.bottom - a.bottom
        : side === "left"
          ? a.left - s.left
          : s.right - a.right;
  return { side, clearance: Math.max(0, clearance) };
}

type OverlayRec = { readonly popup: Element | null; readonly anchor: Element | null };
const openOverlays: OverlayRec[] = [];
export const activeOverlay = (): OverlayRec | null => openOverlays.at(-1) ?? null;

function trackOverlay(rec: OverlayRec, open: boolean) {
  const i = openOverlays.findIndex((e) => e.popup === rec.popup);
  if (i >= 0) openOverlays.splice(i, 1);
  if (open) openOverlays.push(rec);
}

let stylesReady = false;
export function ensureAnchorStyles() {
  if (stylesReady || !document.head) return;
  stylesReady = true;
  const s = document.head.appendChild(document.createElement("style"));
  s.setAttribute("data-pe-overlays", "");
  s.textContent = `@supports (position-area: block-end) {
  [popover][data-pe-anchored] {
    position: fixed; inset: auto; margin: 0; container-type: anchored;
    position-area: var(--pe-pos-area, block-end span-inline-end);
    position-try-fallbacks: var(--pe-pos-try, flip-block, flip-inline, flip-block flip-inline);
    margin-block: var(--pe-off-bs, 0px) var(--pe-off-be, 0px);
    margin-inline: var(--pe-off-is, 0px) var(--pe-off-ie, 0px);
    transform-origin: var(--pe-origin, top left);
  }
  [popover][data-pe-anchored]:not(:popover-open) { display: none; }
}`;
}

export function anchorVars(
  side: Side,
  align: Align,
  offset: number,
  tryFallbacks = "flip-block, flip-inline, flip-block flip-inline",
  extra?: CSSProperties,
): CSSProperties {
  const v = side === "top" || side === "bottom";
  const axis =
    side === "bottom"
      ? "block-end"
      : side === "top"
        ? "block-start"
        : side === "right"
          ? "inline-end"
          : "inline-start";
  const span =
    align === "center"
      ? ""
      : ` span-${v ? "inline" : "block"}-${align === "start" ? "end" : "start"}`;
  const oX =
    side === "right"
      ? "left"
      : side === "left"
        ? "right"
        : align === "start"
          ? "left"
          : align === "end"
            ? "right"
            : "center";
  const oY =
    side === "bottom"
      ? "top"
      : side === "top"
        ? "bottom"
        : align === "start"
          ? "top"
          : align === "end"
            ? "bottom"
            : "center";
  return {
    "--pe-pos-area": `${axis}${span}`,
    "--pe-pos-try": tryFallbacks,
    "--pe-origin": `${oY} ${oX}`,
    "--pe-off-bs": side === "bottom" ? `${offset}px` : "0px",
    "--pe-off-be": side === "top" ? `${offset}px` : "0px",
    "--pe-off-is": side === "right" ? `${offset}px` : "0px",
    "--pe-off-ie": side === "left" ? `${offset}px` : "0px",
    ...extra,
  } as CSSProperties;
}

export function mergeRefs<T>(...refs: Array<Ref<T> | undefined>) {
  return (node: T | null) => {
    for (const r of refs) {
      if (typeof r === "function") r(node);
      else if (r && "current" in r) (r as { current: T | null }).current = node;
    }
  };
}

export function mergeElement(
  el: ReactElement<Record<string, unknown>>,
  extra: Record<string, unknown>,
) {
  const p = el.props;
  const out: Record<string, unknown> = { ...extra, ...p };
  if (extra.className || p.className)
    out.className = cn(extra.className as string, p.className as string);
  if (extra.ref || p.ref) out.ref = mergeRefs(extra.ref as Ref<unknown>, p.ref as Ref<unknown>);
  for (const [k, fn] of Object.entries(extra)) {
    if (k.startsWith("on") && typeof fn === "function" && typeof p[k] === "function") {
      const orig = p[k] as (e: unknown) => void;
      out[k] = (e: unknown) => {
        orig(e);
        (fn as (e: unknown) => void)(e);
      };
    }
  }
  if (p.children === undefined && extra.children !== undefined) out.children = extra.children;
  return cloneElement(el, out);
}

export function makeDetails(
  reason: OverlayChangeReason,
  event?: Event,
  trigger?: Element | null,
): OverlayChangeDetails {
  let canceled = false;
  return {
    reason,
    event,
    trigger,
    cancel() {
      canceled = true;
    },
    get isCanceled() {
      return canceled;
    },
  };
}

export function showAnchored(el: HTMLElement | null, source: Element | null) {
  if (!el || typeof el.showPopover !== "function" || el.matches(":popover-open")) return;
  try {
    if (source) {
      (el as HTMLElement & { showPopover(o?: { source?: Element }): void }).showPopover({ source });
    } else el.showPopover();
  } catch {
    try {
      el.showPopover();
    } catch {
      /* ignore */
    }
  }
}

export function hideAnchored(el: HTMLElement | null) {
  if (!el || typeof el.hidePopover !== "function" || !el.matches(":popover-open")) return;
  try {
    el.hidePopover();
  } catch {
    /* ignore */
  }
}

const isInnerEscape = (t: EventTarget | null) =>
  t instanceof Element &&
  Boolean(t.closest('.cm-editor, .cm-content, [role="combobox"][aria-expanded="true"]'));

interface PopoverCtx {
  open: boolean;
  replace: boolean;
  triggerRef: RefObject<HTMLElement | null>;
  popupRef: RefObject<HTMLDivElement | null>;
  titleId: string;
  hasTitle: boolean;
  setHasTitle: (v: boolean) => void;
  interaction: RefObject<Interaction>;
  hoverClose: RefObject<number | null>;
  requestOpen: (next: boolean, reason: OverlayChangeReason, event?: Event) => boolean;
  schedule: (next: boolean, delay: number, event?: Event) => void;
  cancel: () => void;
}
const PopoverContext = createContext<PopoverCtx | null>(null);

export interface PopoverProps {
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean, details: OverlayChangeDetails) => void;
  replaceOnSiblingOpen?: boolean;
  children?: ReactNode;
}

export function Popover({
  open: controlled,
  defaultOpen = false,
  onOpenChange,
  replaceOnSiblingOpen: replace = true,
  children,
}: PopoverProps) {
  const [uncontrolled, setUncontrolled] = useState(defaultOpen);
  const [hasTitle, setHasTitle] = useState(false);
  const titleId = useId();
  const triggerRef = useRef<HTMLElement | null>(null);
  const popupRef = useRef<HTMLDivElement | null>(null);
  const interaction = useRef<Interaction>("programmatic");
  const hoverClose = useRef<number | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const open = controlled ?? uncontrolled;

  const cancel = () => {
    clearTimeout(timer.current);
    timer.current = undefined;
  };
  useEffect(() => cancel, []);

  const requestOpen = (next: boolean, reason: OverlayChangeReason, event?: Event) => {
    cancel();
    const d = makeDetails(reason, event, triggerRef.current);
    onOpenChange?.(next, d);
    if (d.isCanceled) return false;
    if (controlled === undefined) setUncontrolled(next);
    return true;
  };

  const schedule = (next: boolean, delay: number, event?: Event) => {
    cancel();
    if (next && open) return;
    timer.current = setTimeout(() => {
      if (
        !next &&
        (triggerRef.current?.matches(":hover, :focus-within") ||
          popupRef.current?.matches(":hover, :focus-within"))
      )
        return;
      if (next) interaction.current = "pointer";
      requestOpen(next, "trigger-hover", event);
    }, delay);
  };

  return (
    <PopoverContext
      value={{
        open,
        replace,
        triggerRef,
        popupRef,
        titleId,
        hasTitle,
        setHasTitle,
        interaction,
        hoverClose,
        requestOpen,
        schedule,
        cancel,
      }}
    >
      {children}
    </PopoverContext>
  );
}

export interface PopoverTriggerProps extends ComponentProps<"button"> {
  kind?: "quiet" | "framed";
  render?: ReactElement<Record<string, unknown>>;
  nativeButton?: boolean;
  openOnHover?: boolean;
  delay?: number;
  closeDelay?: number;
}

export function PopoverTrigger({
  kind,
  render,
  nativeButton: _n,
  openOnHover = false,
  delay = 300,
  closeDelay = 150,
  children,
  className,
  ref,
  ...props
}: PopoverTriggerProps) {
  const ctx = use(PopoverContext);
  if (ctx) ctx.hoverClose.current = openOnHover ? closeDelay : null;
  const triggerProps: Record<string, unknown> = {
    ...props,
    ref: mergeRefs(ctx?.triggerRef as Ref<HTMLElement>, ref as Ref<HTMLElement>),
    "data-kind": kind,
    "aria-expanded": ctx?.open,
    className: cn(
      kind === "framed" && !render
        ? "inline-flex h-(--control-h) items-center gap-1 rounded-control border border-line px-(--control-pad-x) t-small text-ink"
        : undefined,
      className,
    ),
    onClick: (e: React.MouseEvent<HTMLButtonElement>) => {
      props.onClick?.(e);
      if (e.defaultPrevented || !ctx) return;
      ctx.interaction.current = e.detail === 0 ? "keyboard" : "pointer";
      ctx.requestOpen(!ctx.open, "trigger-press", e.nativeEvent);
    },
    onKeyDown: (e: React.KeyboardEvent<HTMLButtonElement>) => {
      props.onKeyDown?.(e);
      if (ctx && (e.key === "Enter" || e.key === " ")) ctx.interaction.current = "keyboard";
    },
    onPointerEnter: (e: React.PointerEvent<HTMLButtonElement>) => {
      props.onPointerEnter?.(e);
      if (openOnHover) ctx?.schedule(true, delay, e.nativeEvent);
    },
    onPointerLeave: (e: React.PointerEvent<HTMLButtonElement>) => {
      props.onPointerLeave?.(e);
      if (openOnHover) ctx?.schedule(false, closeDelay);
    },
    onFocus: (e: React.FocusEvent<HTMLButtonElement>) => {
      props.onFocus?.(e);
      if (openOnHover && ctx && e.currentTarget.matches(":focus-visible")) {
        ctx.interaction.current = "keyboard";
        ctx.requestOpen(true, "trigger-hover", e.nativeEvent);
      }
    },
    onBlur: (e: React.FocusEvent<HTMLButtonElement>) => {
      props.onBlur?.(e);
      if (openOnHover) ctx?.schedule(false, closeDelay);
    },
    children,
  };
  if (render && isValidElement<Record<string, unknown>>(render))
    return mergeElement(render, triggerProps);
  return <button type="button" {...(triggerProps as ComponentProps<"button">)} />;
}

export interface PopoverContentProps extends Omit<ComponentProps<"div">, "className"> {
  side?: Side;
  align?: Align;
  sideOffset?: number | ((d: { side: Side; align: Align }) => number);
  alignOffset?: number;
  anchor?: AnchorInput;
  collisionBoundary?: Element | null;
  collisionPadding?: number;
  collisionAvoidance?: {
    side?: "flip" | "none";
    align?: "shift" | "none";
    fallbackAxisSide?: "start" | "end" | "none";
  };
  keepMounted?: boolean;
  container?: HTMLElement | null;
  initialFocus?:
    | boolean
    | RefObject<HTMLElement | null>
    | ((t: Interaction) => boolean | HTMLElement | null);
  facing?: boolean;
  className?: string;
}

function resolveAnchor(input: AnchorInput | undefined, fallback: HTMLElement | null) {
  const raw = typeof input === "function" ? input() : input;
  if (!raw) return { element: fallback, rect: fallback?.getBoundingClientRect() ?? null };
  if (raw instanceof Element) return { element: raw, rect: raw.getBoundingClientRect() };
  if ("current" in raw)
    return { element: raw.current, rect: raw.current?.getBoundingClientRect() ?? null };
  return { element: raw.contextElement ?? fallback, rect: raw.getBoundingClientRect() };
}

function resolveSubject(src: SubjectSource): DOMRect | null {
  if (!src) return null;
  if (typeof src === "function") return src();
  if ("current" in src) return src.current?.getBoundingClientRect() ?? null;
  return "width" in src && "height" in src ? src : null;
}

export function PopoverContent({
  side: sideProp,
  align = "start",
  sideOffset = 6,
  alignOffset: _ao,
  anchor,
  collisionBoundary,
  collisionPadding = 8,
  collisionAvoidance,
  keepMounted = false,
  container,
  initialFocus = false,
  facing = false,
  className,
  style,
  children,
  ref,
  onPointerEnter,
  onPointerLeave,
  ...props
}: PopoverContentProps) {
  const ctx = use(PopoverContext);
  const subjectBox = use(SubjectBoxCtx);
  const doc = use(AttentionDocument);
  const registry = use(RegistryContext);
  const open = ctx?.open ?? false;
  const replace = ctx?.replace ?? true;
  const localRef = useRef<HTMLDivElement | null>(null);
  const escClosing = useRef(false);
  const [resolved, setResolved] = useState<{ side: Side; clearance: number }>({
    side: sideProp ?? "bottom",
    clearance: 0,
  });

  useLayoutEffect(() => {
    const el = localRef.current;
    if (!el) return;
    const onToggle = (e: Event) => {
      const next = (e as ToggleEvent).newState === "open";
      const source = resolveAnchor(anchor, ctx?.triggerRef.current ?? null).element;
      trackOverlay({ popup: el, anchor: source }, next);
      if (!next && ctx?.open) {
        const reason: OverlayChangeReason = escClosing.current ? "escape-key" : "outside-press";
        escClosing.current = false;
        if (!ctx.requestOpen(false, reason, e))
          queueMicrotask(() => el.isConnected && showAnchored(el, source));
      }
    };
    el.addEventListener("toggle", onToggle);
    if (!open) {
      hideAnchored(el);
    } else {
      ensureAnchorStyles();
      const { element, rect: aRect } = resolveAnchor(anchor, ctx?.triggerRef.current ?? null);
      if (collisionBoundary || sideProp) {
        setResolved({ side: sideProp ?? "bottom", clearance: 0 });
      } else {
        const sRect =
          resolveSubject(subjectBox) ?? (doc ? (registry.get(picture(doc)).box?.() ?? null) : null);
        setResolved(
          aRect && sRect && sRect.width > 0 && sRect.height > 0
            ? sideAwayFrom(aRect, sRect)
            : { side: "bottom", clearance: 0 },
        );
      }
      showAnchored(el, element);
      if (el.matches(":popover-open")) trackOverlay({ popup: el, anchor: element }, true);
      if (initialFocus) {
        const mode = ctx?.interaction.current ?? "programmatic";
        const target =
          typeof initialFocus === "function"
            ? initialFocus(mode)
            : typeof initialFocus === "object" && "current" in initialFocus
              ? initialFocus.current
              : initialFocus;
        if (target instanceof HTMLElement) focusQuiet(target);
        else if (target === true) focusQuiet(el);
      }
    }
    return () => {
      el.removeEventListener("toggle", onToggle);
      if (!el.isConnected || !el.matches(":popover-open"))
        trackOverlay({ popup: el, anchor: null }, false);
    };
  }, [open, sideProp, collisionBoundary, anchor, subjectBox, doc, registry, ctx, initialFocus]);

  useEffect(() => {
    const el = localRef.current;
    if (!open || !el) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (activeOverlay()?.popup && activeOverlay()?.popup !== el) return;
      if (isInnerEscape(e.target)) return void e.preventDefault();
      escClosing.current = true;
      e.stopPropagation();
      if (!replace) {
        e.preventDefault();
        ctx?.requestOpen(false, "escape-key", e);
      }
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [open, replace, ctx]);

  if (!open && !keepMounted) return null;
  const side = resolved.side;
  const totalOffset =
    (typeof sideOffset === "function" ? sideOffset({ side, align }) : sideOffset) +
    resolved.clearance;
  const availW = collisionBoundary
    ? `${Math.max(120, Math.round(collisionBoundary.getBoundingClientRect().width - collisionPadding * 2))}px`
    : `calc(100vw - ${collisionPadding * 2}px)`;

  const popup = (
    <div
      ref={mergeRefs(ctx?.popupRef as Ref<HTMLDivElement>, localRef, ref)}
      popover={replace ? "auto" : "manual"}
      data-slot="popover-content"
      data-surface="artifact"
      data-pe-anchored=""
      data-facing={facing ? "" : undefined}
      data-side={side}
      aria-labelledby={ctx?.hasTitle ? ctx.titleId : undefined}
      style={anchorVars(
        side,
        align,
        totalOffset,
        collisionAvoidance?.side === "none" ? "none" : undefined,
        { "--available-width": availW, ...style } as CSSProperties,
      )}
      className={cn(
        "float-surface z-popup max-h-[calc(100dvh-16px)] max-w-(--available-width) overflow-y-auto overscroll-contain p-2 text-ink t-prose",
        className,
      )}
      onPointerEnter={(e) => {
        ctx?.cancel();
        onPointerEnter?.(e);
      }}
      onPointerLeave={(e) => {
        if (ctx?.hoverClose.current != null) ctx.schedule(false, ctx.hoverClose.current);
        onPointerLeave?.(e);
      }}
      {...props}
    >
      <SideCtx value={side}>{children}</SideCtx>
    </div>
  );
  return container ? createPortal(popup, container) : popup;
}

export type SubjectPopoverContentProps = Omit<PopoverContentProps, "side" | "align">;
export const SubjectPopoverContent = (props: SubjectPopoverContentProps) => (
  <PopoverContent {...props} />
);

export function PopoverTitle({ className, ...props }: ComponentProps<"h2">) {
  const ctx = use(PopoverContext);
  useEffect(() => {
    ctx?.setHasTitle(true);
    return () => ctx?.setHasTitle(false);
  }, [ctx]);
  return <h2 id={ctx?.titleId} className={cn("t-title text-ink", className)} {...props} />;
}

export const PopoverDescription = ({ className, ...props }: ComponentProps<"p">) => (
  <p className={cn("t-small text-ink-2", className)} {...props} />
);

export function PopoverClose({ onClick, ...props }: ComponentProps<"button">) {
  const ctx = use(PopoverContext);
  return (
    <button
      type="button"
      onClick={(e) => {
        onClick?.(e);
        if (!e.defaultPrevented) ctx?.requestOpen(false, "trigger-press", e.nativeEvent);
      }}
      {...props}
    />
  );
}
