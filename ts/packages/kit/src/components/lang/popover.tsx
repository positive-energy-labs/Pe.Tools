import { RegistryContext } from "@effect/atom-react";
import {
  createContext,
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
  type RefObject,
} from "react";
import { cn, focusQuiet } from "../../lib/utils";
import { AttentionDocument, HOVER_GRACE, picture } from "./attention";
import {
  anchorStyle,
  lingering,
  mergeRefs,
  slot,
  useOpenState,
  useTopLayer,
  type Align,
  type OverlayChangeDetails,
  type Side,
} from "./top-layer";

export type { Align, OverlayChangeDetails, Side } from "./top-layer";

type Interaction = "keyboard" | "pointer" | "programmatic";
type SubjectSource = DOMRect | RefObject<Element | null> | (() => DOMRect | null) | null;
export interface VirtualAnchor {
  contextElement?: Element | null;
  getBoundingClientRect(): DOMRect;
}
export type AnchorInput =
  | Element
  | VirtualAnchor
  | RefObject<Element | null>
  | (() => Element | VirtualAnchor | null)
  | null;

const SubjectBoxCtx = createContext<SubjectSource>(null);
const SideCtx = createContext<Side>("bottom");

/** The picture region a popover must not cover (I5); a pane with a picture provides it. */
export const SubjectBox = ({ box, children }: { box: SubjectSource; children: ReactNode }) => (
  <SubjectBoxCtx value={box}>{children}</SubjectBoxCtx>
);
export const usePopoverSide = (): Side => use(SideCtx);

/** Pick the half-plane away from `subject` and clearance needed to stay disjoint from it (I5). */
export function sideAwayFrom(a: DOMRect, s: DOMRect): { side: Side; clearance: number } {
  const gaps: [Side, number][] = [
    ["bottom", a.top - s.bottom],
    ["top", s.top - a.bottom],
    ["right", a.left - s.right],
    ["left", s.left - a.right],
  ];
  let [side, gap] = gaps.reduce((x, y) => (y[1] > x[1] ? y : x));
  if (gap < 0) {
    const dx = (a.left + a.right - s.left - s.right) / 2;
    const dy = (a.top + a.bottom - s.top - s.bottom) / 2;
    side = Math.abs(dy) >= Math.abs(dx) ? (dy < 0 ? "top" : "bottom") : dx < 0 ? "left" : "right";
  }
  const clearance = {
    top: a.top - s.top,
    bottom: s.bottom - a.bottom,
    left: a.left - s.left,
    right: s.right - a.right,
  }[side];
  return { side, clearance: Math.max(0, clearance) };
}

type OverlayRec = { readonly popup: Element; readonly anchor: Element | null };
const openOverlays: OverlayRec[] = [];
/** The topmost open popover: Escape and route keys yield to it. */
export const activeOverlay = (): OverlayRec | null => openOverlays.at(-1) ?? null;
const track = (popup: Element, anchor: Element | null, open: boolean) => {
  const i = openOverlays.findIndex((rec) => rec.popup === popup);
  if (i >= 0) openOverlays.splice(i, 1);
  if (open) openOverlays.push({ popup, anchor });
};

const innerEscape = (t: EventTarget | null) =>
  t instanceof Element && t.closest('.cm-editor, [role="combobox"][aria-expanded="true"]') != null;

type PopoverCtx = ReturnType<typeof useOpenState> & {
  replace: boolean;
  triggerRef: RefObject<HTMLElement | null>;
  popupRef: RefObject<HTMLDivElement | null>;
  titleId: string;
  titled: (on: boolean) => void;
  hasTitle: boolean;
  interaction: RefObject<Interaction>;
  hoverClose: RefObject<number | null>;
};
const PopoverContext = createContext<PopoverCtx | null>(null);

export interface PopoverProps {
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean, details: OverlayChangeDetails) => void;
  /** `false` keeps siblings open (`popover="manual"`); Escape still closes the topmost. */
  replaceOnSiblingOpen?: boolean;
  children?: ReactNode;
}

export function Popover({
  open,
  defaultOpen = false,
  onOpenChange,
  replaceOnSiblingOpen = true,
  children,
}: PopoverProps) {
  const triggerRef = useRef<HTMLElement | null>(null);
  const state = useOpenState(open, defaultOpen, onOpenChange, triggerRef);
  const [hasTitle, titled] = useState(false);
  const ctx: PopoverCtx = {
    ...state,
    replace: replaceOnSiblingOpen,
    triggerRef,
    popupRef: useRef(null),
    titleId: useId(),
    titled,
    hasTitle,
    interaction: useRef<Interaction>("programmatic"),
    hoverClose: useRef(null),
  };
  return <PopoverContext value={ctx}>{children}</PopoverContext>;
}

export interface PopoverTriggerProps extends ComponentProps<"button"> {
  kind?: "quiet" | "framed";
  render?: ReactElement<Record<string, unknown>>;
  openOnHover?: boolean;
  delay?: number;
  closeDelay?: number;
}

export function PopoverTrigger({
  kind,
  render,
  openOnHover = false,
  delay = 300,
  closeDelay = 150,
  className,
  ref,
  ...props
}: PopoverTriggerProps) {
  const ctx = use(PopoverContext);
  if (ctx) ctx.hoverClose.current = openOnHover ? closeDelay : null;
  const hoverClose = () => openOnHover && ctx?.later(closeDelay, () => closeUnlessLingering(ctx));
  return slot(render, {
    ...props,
    ref: mergeRefs(ctx?.triggerRef, ref as RefObject<HTMLElement | null>),
    "data-kind": kind,
    "aria-expanded": ctx?.open,
    "data-popup-open": ctx?.open ? "" : undefined,
    className: cn(
      kind === "framed" &&
        !render &&
        "inline-flex h-(--control-h) items-center gap-1 rounded-control border border-line px-(--control-pad-x) t-small text-ink",
      className,
    ),
    onClick: (e: React.MouseEvent<HTMLButtonElement>) => {
      props.onClick?.(e);
      if (e.defaultPrevented || !ctx) return;
      ctx.interaction.current = e.detail === 0 ? "keyboard" : "pointer";
      ctx.request(!ctx.open, "trigger-press", e.nativeEvent);
    },
    onPointerEnter: (e: React.PointerEvent<HTMLButtonElement>) => {
      props.onPointerEnter?.(e);
      if (!openOnHover || !ctx || ctx.open) return;
      ctx.later(delay, () => {
        ctx.interaction.current = "pointer";
        ctx.request(true, "trigger-hover", e.nativeEvent);
      });
    },
    onPointerLeave: (e: React.PointerEvent<HTMLButtonElement>) => {
      props.onPointerLeave?.(e);
      hoverClose();
    },
    onFocus: (e: React.FocusEvent<HTMLButtonElement>) => {
      props.onFocus?.(e);
      if (!openOnHover || !ctx || !e.currentTarget.matches(":focus-visible")) return;
      ctx.interaction.current = "keyboard";
      ctx.request(true, "trigger-hover", e.nativeEvent);
    },
    onBlur: (e: React.FocusEvent<HTMLButtonElement>) => {
      props.onBlur?.(e);
      hoverClose();
    },
  });
}

const closeUnlessLingering = (ctx: PopoverCtx) =>
  lingering(ctx.triggerRef.current, ctx.popupRef.current) || ctx.request(false, "trigger-hover");

export interface PopoverContentProps extends Omit<ComponentProps<"div">, "className"> {
  side?: Side;
  align?: Align;
  sideOffset?: number | (() => number);
  anchor?: AnchorInput;
  /** Bounds the popup's width and pins its side (a floater's field). */
  collisionBoundary?: Element | null;
  initialFocus?: boolean | ((interaction: Interaction) => boolean);
  /** Rows marked `data-facing-rows` read outward from the anchor when the popup opens upward. */
  facing?: boolean;
  className?: string;
}

function anchorOf(input: AnchorInput | undefined, fallback: HTMLElement | null) {
  const raw =
    typeof input === "function" ? input() : input && "current" in input ? input.current : input;
  if (!raw) return { element: fallback, rect: fallback?.getBoundingClientRect() ?? null };
  if (raw instanceof Element) return { element: raw, rect: raw.getBoundingClientRect() };
  return { element: raw.contextElement ?? fallback, rect: raw.getBoundingClientRect() };
}

function subjectRect(src: SubjectSource): DOMRect | null {
  if (typeof src === "function") return src();
  if (src && "current" in src) return src.current?.getBoundingClientRect() ?? null;
  return src;
}

export function PopoverContent({
  side: sideProp,
  align = "start",
  sideOffset = 6,
  anchor,
  collisionBoundary,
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
  const escaping = useRef(false);
  const [placed, setPlaced] = useState({ side: sideProp ?? "bottom", clearance: 0 });
  const source = () => anchorOf(anchor, ctx?.triggerRef.current ?? null).element;

  const present = useTopLayer(localRef, open, source, (shown, event) => {
    track(localRef.current!, source(), shown);
    if (shown || !ctx?.open) return;
    ctx.request(false, escaping.current ? "escape-key" : "outside-press", event);
    escaping.current = false;
  });

  useLayoutEffect(() => {
    const el = localRef.current;
    if (!open || !el) return;
    const subject =
      subjectRect(subjectBox) ?? (doc ? (registry.get(picture(doc)).box?.() ?? null) : null);
    const { rect } = anchorOf(anchor, ctx?.triggerRef.current ?? null);
    const next =
      !collisionBoundary && !sideProp && rect && subject?.width && subject.height
        ? sideAwayFrom(rect, subject)
        : { side: sideProp ?? "bottom", clearance: 0 };
    setPlaced((p) => (p.side === next.side && p.clearance === next.clearance ? p : next));
    const focus =
      typeof initialFocus === "function"
        ? initialFocus(ctx?.interaction.current ?? "programmatic")
        : initialFocus;
    if (focus) focusQuiet(el);
  }, [open, sideProp, collisionBoundary, anchor, subjectBox, doc, registry]);
  useLayoutEffect(() => {
    const el = localRef.current;
    return () => void (el && track(el, null, false));
  }, [present]);

  useEffect(() => {
    const el = localRef.current;
    if (!open || !el) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if ((activeOverlay()?.popup ?? el) !== el) return;
      if (innerEscape(e.target)) {
        e.preventDefault();
        return;
      }
      escaping.current = true;
      e.stopPropagation();
      if (replace) return; // the native light dismiss closes `popover="auto"`
      e.preventDefault();
      ctx?.request(false, "escape-key", e);
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [open, replace, ctx]);

  if (!present) return null;
  const { side, clearance } = placed;
  const offset = (typeof sideOffset === "function" ? sideOffset() : sideOffset) + clearance;
  const bound = collisionBoundary?.getBoundingClientRect().width;
  return (
    <div
      ref={mergeRefs(ctx?.popupRef, localRef, ref)}
      popover={replace ? "auto" : "manual"}
      data-slot="popover-content"
      data-surface="artifact"
      data-facing={facing ? "" : undefined}
      data-side={side}
      aria-labelledby={ctx?.hasTitle ? ctx.titleId : undefined}
      style={
        {
          ...anchorStyle(side, align, offset),
          "--available-width": bound
            ? `${Math.max(120, Math.round(bound - 16))}px`
            : "calc(100vw - 16px)",
          ...style,
        } as CSSProperties
      }
      className={cn(
        "float-surface z-popup max-h-[calc(100dvh-16px)] max-w-(--available-width) overflow-y-auto overscroll-contain p-2 text-ink t-prose",
        className,
      )}
      onPointerEnter={(e) => {
        ctx?.cancel();
        onPointerEnter?.(e);
      }}
      onPointerLeave={(e) => {
        const ms = ctx?.hoverClose.current;
        if (ctx && ms != null) ctx.later(ms, () => closeUnlessLingering(ctx));
        onPointerLeave?.(e);
      }}
      {...props}
    >
      <SideCtx value={side}>{children}</SideCtx>
    </div>
  );
}

export type SubjectPopoverContentProps = Omit<PopoverContentProps, "side" | "align">;
/** A popover that places itself away from the pane's picture (I5) instead of on a fixed side. */
export const SubjectPopoverContent = (props: SubjectPopoverContentProps) => (
  <PopoverContent {...props} />
);

export function PopoverTitle({ className, ...props }: ComponentProps<"h2">) {
  const ctx = use(PopoverContext);
  useEffect(() => {
    ctx?.titled(true);
    return () => ctx?.titled(false);
  }, [ctx?.titled]);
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
        if (!e.defaultPrevented) ctx?.request(false, "trigger-press", e.nativeEvent);
      }}
      {...props}
    />
  );
}

/** A popover that opens on hover, and pins when pressed; a second press or a dismissal unpins it. */
export function HoverCard({ onOpenChange, ...props }: PopoverProps) {
  const pin = useRef({ pinned: false, hovered: false });
  return (
    <Popover
      {...props}
      onOpenChange={(next, details) => {
        const p = pin.current;
        const { reason } = details;
        if (next) {
          p.hovered = reason === "trigger-hover";
          p.pinned ||= reason === "trigger-press";
        } else if (reason === "trigger-press" && p.hovered && !p.pinned) {
          p.pinned = true;
          p.hovered = false;
          return details.cancel();
        } else if (reason === "trigger-hover" && p.pinned) return details.cancel();
        else p.pinned = p.hovered = false;
        onOpenChange?.(next, details);
      }}
    />
  );
}

export const HoverCardTrigger = (props: PopoverTriggerProps) => (
  <PopoverTrigger openOnHover delay={500} closeDelay={HOVER_GRACE} {...props} />
);

export const HoverCardContent = (props: PopoverContentProps) => (
  <PopoverContent
    data-slot="hover-card-content"
    initialFocus={(t) => t === "keyboard"}
    {...props}
  />
);
