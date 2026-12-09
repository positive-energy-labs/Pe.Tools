import {
  cloneElement,
  createContext,
  isValidElement,
  use,
  useEffect,
  useId,
  useRef,
  useState,
  type ComponentProps,
  type ReactElement,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { cn } from "../../lib/utils";
import {
  anchorStyle,
  lingering,
  mergeRefs,
  slot,
  useOpenState,
  useTopLayer,
  type Align,
  type OverlayChangeDetails,
  type OverlayChangeReason,
  type Side,
} from "./top-layer";

const WARM_MS = 400;
const LEAVE_MS = 180;
const TIP =
  "float-surface z-popup w-max max-w-[min(24rem,calc(100vw-16px))] px-2 py-1 t-small text-ink";

// A press leaves the pointer resting on its target; only real movement may summon a tip again.
let pointerStill = false;
let watching = false;
const still = () => {
  if (!watching) {
    watching = true;
    document.addEventListener("pointerdown", () => void (pointerStill = true), true);
    document.addEventListener(
      "pointermove",
      (e) => {
        if (e.movementX || e.movementY) pointerStill = false;
      },
      true,
    );
  }
  return pointerStill;
};

type Active = { id: string; close: () => void };
type GroupCtx = { delay: number; active: RefObject<Active | null>; warmUntil: RefObject<number> };
const GroupContext = createContext<GroupCtx | null>(null);

/** Tips in one group share a delay; once one shows, its neighbours show at once (warm hand-off). */
export function TooltipProvider({
  delay = 350,
  children,
}: {
  delay?: number;
  children: ReactNode;
}) {
  const group = { delay, active: useRef<Active | null>(null), warmUntil: useRef(0) };
  return <GroupContext value={group}>{children}</GroupContext>;
}

type TipCtx = {
  id: string;
  open: boolean;
  triggerRef: RefObject<HTMLElement | null>;
  popupRef: RefObject<HTMLDivElement | null>;
  setOpen: (next: boolean, reason: OverlayChangeReason, event?: Event) => void;
  show: (immediate: boolean, event?: Event) => void;
  hide: (grace?: number) => void;
  cancel: () => void;
};
const TooltipContext = createContext<TipCtx | null>(null);

export interface TooltipProps {
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean, details: OverlayChangeDetails) => void;
  children: ReactNode;
}

export function Tooltip({ open, defaultOpen = false, onOpenChange, children }: TooltipProps) {
  const group = use(GroupContext);
  const id = useId();
  const triggerRef = useRef<HTMLElement | null>(null);
  const popupRef = useRef<HTMLDivElement | null>(null);
  const state = useOpenState(open, defaultOpen, onOpenChange, triggerRef);

  const setOpen = (next: boolean, reason: OverlayChangeReason, event?: Event) => {
    if (!state.request(next, reason, event) || !group) return;
    const active = group.active.current;
    if (next) {
      if (active?.id !== id) active?.close();
      group.active.current = { id, close: () => state.request(false, "sibling-open") };
    } else if (active?.id === id) {
      group.active.current = null;
      group.warmUntil.current = Date.now() + WARM_MS;
    }
  };
  const show = (immediate: boolean, event?: Event) => {
    state.cancel();
    if (state.open) return;
    const warm =
      group != null && (group.active.current != null || Date.now() < group.warmUntil.current);
    if (immediate || warm) setOpen(true, "trigger-hover", event);
    else state.later(group?.delay ?? 350, () => setOpen(true, "trigger-hover", event));
  };
  const hide = (grace = LEAVE_MS) =>
    state.later(grace, () => {
      if (!lingering(triggerRef.current, popupRef.current)) setOpen(false, "trigger-hover");
    });

  const ctx = {
    id,
    open: state.open,
    triggerRef,
    popupRef,
    setOpen,
    show,
    hide,
    cancel: state.cancel,
  };
  return <TooltipContext value={ctx}>{children}</TooltipContext>;
}

export interface TooltipTriggerProps extends ComponentProps<"button"> {
  render?: ReactElement<Record<string, unknown>>;
  closeOnClick?: boolean;
}

export function TooltipTrigger({
  render,
  closeOnClick = true,
  ref,
  ...props
}: TooltipTriggerProps) {
  const ctx = use(TooltipContext);
  return slot(render, {
    ...props,
    ref: mergeRefs(ctx?.triggerRef, ref as RefObject<HTMLElement | null>),
    "aria-describedby": props["aria-describedby"] ?? (ctx?.open ? ctx.id : undefined),
    onPointerEnter: (e: React.PointerEvent<HTMLButtonElement>) => {
      props.onPointerEnter?.(e);
      if (!still()) ctx?.show(false, e.nativeEvent);
    },
    onPointerLeave: (e: React.PointerEvent<HTMLButtonElement>) => {
      props.onPointerLeave?.(e);
      ctx?.hide();
    },
    onPointerDown: (e: React.PointerEvent<HTMLButtonElement>) => {
      props.onPointerDown?.(e);
      if (closeOnClick) ctx?.setOpen(false, "trigger-press", e.nativeEvent);
    },
    onFocus: (e: React.FocusEvent<HTMLButtonElement>) => {
      props.onFocus?.(e);
      if (e.currentTarget.matches(":focus-visible")) ctx?.show(true, e.nativeEvent);
    },
    onBlur: (e: React.FocusEvent<HTMLButtonElement>) => {
      props.onBlur?.(e);
      ctx?.hide(0);
    },
  });
}

export interface TooltipContentProps extends Omit<ComponentProps<"div">, "className"> {
  side?: Side;
  align?: Align;
  sideOffset?: number;
  anchor?: Element | null;
  className?: string;
}

export function TooltipContent({
  side = "top",
  align = "center",
  sideOffset = 6,
  anchor,
  className,
  style,
  children,
  ref,
  onPointerEnter,
  onPointerLeave,
  ...props
}: TooltipContentProps) {
  const ctx = use(TooltipContext);
  const localRef = useRef<HTMLDivElement | null>(null);
  const open = ctx?.open ?? false;
  const present = useTopLayer(
    localRef,
    open,
    () => anchor ?? ctx?.triggerRef.current ?? null,
    // Escape or a press elsewhere light-dismisses a hint natively; the state follows.
    (shown, event) => !shown && ctx?.open && ctx.setOpen(false, "outside-press", event),
  );
  if (!present) return null;
  return (
    <div
      ref={mergeRefs(ctx?.popupRef, localRef, ref)}
      id={ctx?.id}
      popover="hint"
      role="tooltip"
      data-slot="tooltip-content"
      data-surface="artifact"
      data-side={side}
      style={{ ...anchorStyle(side, align, sideOffset), ...style }}
      className={cn(TIP, className)}
      onPointerEnter={(e) => {
        ctx?.cancel();
        onPointerEnter?.(e);
      }}
      onPointerLeave={(e) => {
        ctx?.hide();
        onPointerLeave?.(e);
      }}
      {...props}
    >
      <TooltipProvider delay={0}>{children}</TooltipProvider>
    </div>
  );
}

type TooltipHintProps =
  | {
      content: ReactNode;
      children: ReactNode;
      side?: Side;
      align?: Align;
      keep?: boolean;
      label?: never;
    }
  | {
      content?: undefined;
      children: ReactNode;
      side?: Side;
      align?: Align;
      label?: string;
      keep?: never;
    };

/** With `content`: a hover/focus tip on the child, no wrapper DOM. Without: a `?` toggletip. */
export function TooltipHint(props: TooltipHintProps) {
  if (!("content" in props))
    return (
      <Toggletip side={props.side ?? "bottom"} align={props.align ?? "start"} label={props.label}>
        {props.children}
      </Toggletip>
    );
  const { content, children, side, align, keep } = props as Extract<
    TooltipHintProps,
    { content: ReactNode }
  >;
  const empty = content == null || content === "" || content === false;
  if ((empty && !keep) || !isValidElement<Record<string, unknown>>(children)) return children;
  const described =
    typeof content === "string"
      ? cloneElement(children, {
          "aria-description": children.props["aria-description"] ?? content,
        })
      : children;
  return (
    <Tooltip>
      <TooltipTrigger render={described} />
      {empty ? null : (
        <TooltipContent side={side} align={align}>
          {content}
        </TooltipContent>
      )}
    </Tooltip>
  );
}

function Toggletip({
  side,
  align,
  label = "What is this?",
  children,
}: {
  side: Side;
  align: Align;
  label?: string;
  children: ReactNode;
}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const popupRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => {
    const el = popupRef.current;
    const onToggle = (e: Event) => setOpen((e as ToggleEvent).newState === "open");
    el?.addEventListener("toggle", onToggle);
    return () => {
      clearTimeout(timer.current);
      el?.removeEventListener("toggle", onToggle);
    };
  }, []);
  const show = () => {
    clearTimeout(timer.current);
    if (!popupRef.current?.matches(":popover-open"))
      popupRef.current?.showPopover({ source: triggerRef.current ?? undefined });
  };
  const hideSoon = () => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      if (
        !lingering(triggerRef.current, popupRef.current) &&
        popupRef.current?.matches(":popover-open")
      )
        popupRef.current.hidePopover();
    }, LEAVE_MS);
  };
  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        aria-label={label}
        aria-expanded={open}
        popoverTarget={id}
        popoverTargetAction="show"
        className="inline-grid size-4 place-items-center rounded-full border border-line text-ink-2 t-small hover:text-ink"
        onPointerEnter={() => {
          if (!still()) timer.current = setTimeout(show, 350);
        }}
        onPointerLeave={hideSoon}
        onFocus={(e) => e.currentTarget.matches(":focus-visible") && show()}
        onBlur={hideSoon}
      >
        ?
      </button>
      <div
        ref={popupRef}
        id={id}
        popover="hint"
        role="tooltip"
        data-slot="tooltip-content"
        data-surface="artifact"
        data-side={side}
        style={anchorStyle(side, align, 6)}
        className={TIP}
        onPointerEnter={() => clearTimeout(timer.current)}
        onPointerLeave={hideSoon}
      >
        <TooltipProvider delay={0}>{children}</TooltipProvider>
      </div>
    </>
  );
}

const SVG_TIP_ATTRS = ["data-svg-tip", "tabindex", "aria-description", "data-reach"] as const;

/** A tip for an SVG mark: decorates its parent element (focusable, described, reachable) in place. */
export function SvgTip({ content }: { content: ReactNode }) {
  const metaRef = useRef<SVGMetadataElement | null>(null);
  const [target, setTarget] = useState<SVGElement | null>(null);
  const [open, setOpen] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const after = (ms: number, next: boolean) => {
    clearTimeout(timer.current);
    if (ms) timer.current = setTimeout(() => setOpen(next), ms);
    else setOpen(next);
  };

  useEffect(() => {
    const el = metaRef.current?.parentElement;
    if (!(el instanceof SVGElement)) return;
    setTarget(el);
    const ownsReach = !el.hasAttribute("data-subject");
    const prior = SVG_TIP_ATTRS.map((a) => [a, el.getAttribute(a)] as const);
    const reach = (v: string) => ownsReach && el.setAttribute("data-reach", v);
    el.setAttribute("data-svg-tip", "");
    if (!el.hasAttribute("tabindex")) el.setAttribute("tabindex", "0");
    if (typeof content === "string") el.setAttribute("aria-description", content);
    reach("rest");
    const on: Record<string, () => void> = {
      pointerenter: () => (reach("hover"), still() || after(350, true)),
      pointerleave: () => (reach(el.matches(":focus") ? "focus" : "rest"), after(LEAVE_MS, false)),
      focus: () => (reach("focus"), after(0, true)),
      blur: () => (reach("rest"), after(LEAVE_MS, false)),
      pointerdown: () => after(0, false),
    };
    for (const [k, fn] of Object.entries(on)) el.addEventListener(k, fn);
    return () => {
      clearTimeout(timer.current);
      for (const [k, fn] of Object.entries(on)) el.removeEventListener(k, fn);
      for (const [k, v] of prior) {
        if (k === "data-reach" && !ownsReach) continue;
        if (v === null) el.removeAttribute(k);
        else el.setAttribute(k, v);
      }
    };
  }, [content]);

  return (
    <>
      <metadata ref={metaRef} />
      {target
        ? createPortal(
            <Tooltip open={open} onOpenChange={setOpen}>
              <TooltipContent
                anchor={target}
                onPointerEnter={() => clearTimeout(timer.current)}
                onPointerLeave={() => after(LEAVE_MS, false)}
              >
                {content}
              </TooltipContent>
            </Tooltip>,
            target.ownerDocument.body,
          )
        : null}
    </>
  );
}
