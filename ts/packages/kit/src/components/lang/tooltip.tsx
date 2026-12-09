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
  type ReactElement,
  type ReactNode,
  type Ref,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { cn } from "../../lib/utils";
import {
  anchorVars,
  ensureAnchorStyles,
  hideAnchored,
  makeDetails,
  mergeElement,
  mergeRefs,
  showAnchored,
  type Align,
  type OverlayChangeDetails,
  type Side,
} from "./popover";

export { HOVER_GRACE } from "./hover-grace";
export { HoverCard, HoverCardTrigger, HoverCardContent } from "./hover-card";

const WARM_MS = 400;
const LEAVE_MS = 180;
let pointerStill = false;
let guardsReady = false;

function ensureGuards() {
  if (guardsReady || !document.head) return;
  guardsReady = true;
  ensureAnchorStyles();
  document.addEventListener(
    "pointerdown",
    () => {
      pointerStill = true;
    },
    true,
  );
  document.addEventListener(
    "pointermove",
    (e) => {
      if (e.movementX || e.movementY) pointerStill = false;
    },
    true,
  );
  const probe = document.createElement("div");
  probe.popover = "hint";
  if (probe.popover !== "hint") {
    document.addEventListener(
      "beforetoggle",
      (e) => {
        const el = e.target as HTMLElement | null;
        if (
          el?.getAttribute("popover") === "hint" &&
          (e as ToggleEvent).newState === "open" &&
          el.id &&
          document.querySelector(`[popovertarget="${CSS.escape(el.id)}"]`)
        ) {
          el.popover = "auto";
        }
      },
      true,
    );
  }
}

type GroupCtx = {
  delay: number;
  activeId: RefObject<string | null>;
  warmUntil: RefObject<number>;
  closeActive: RefObject<(() => void) | null>;
};
const GroupContext = createContext<GroupCtx | null>(null);
export function TooltipProvider({
  delay = 350,
  children,
}: {
  delay?: number;
  children: ReactNode;
}) {
  const activeId = useRef<string | null>(null);
  const warmUntil = useRef(0);
  const closeActive = useRef<(() => void) | null>(null);
  return (
    <GroupContext value={{ delay, activeId, warmUntil, closeActive }}>{children}</GroupContext>
  );
}

type TipCtx = {
  id: string;
  open: boolean;
  triggerRef: RefObject<HTMLElement | null>;
  popupRef: RefObject<HTMLDivElement | null>;
  setOpen: (next: boolean, reason: OverlayChangeDetails["reason"], event?: Event) => void;
  scheduleOpen: (immediate?: boolean, event?: Event) => void;
  scheduleClose: (grace?: number) => void;
  cancel: () => void;
};
const TooltipContext = createContext<TipCtx | null>(null);

export interface TooltipProps {
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean, details: OverlayChangeDetails) => void;
  children: ReactNode;
}

export function Tooltip({
  open: controlled,
  defaultOpen = false,
  onOpenChange,
  children,
}: TooltipProps) {
  const group = use(GroupContext);
  const id = useId();
  const [uncontrolled, setUncontrolled] = useState(defaultOpen);
  const triggerRef = useRef<HTMLElement | null>(null);
  const popupRef = useRef<HTMLDivElement | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const open = controlled ?? uncontrolled;

  const cancel = () => {
    clearTimeout(timer.current);
    timer.current = undefined;
  };
  useEffect(() => cancel, []);

  const setOpen = (next: boolean, reason: OverlayChangeDetails["reason"], event?: Event) => {
    cancel();
    const d = makeDetails(reason, event, triggerRef.current);
    onOpenChange?.(next, d);
    if (d.isCanceled) return;
    if (next && group) {
      if (group.activeId.current && group.activeId.current !== id) group.closeActive.current?.();
      group.activeId.current = id;
      group.closeActive.current = () => {
        if (controlled === undefined) setUncontrolled(false);
        onOpenChange?.(false, makeDetails("sibling-open", undefined, triggerRef.current));
      };
    } else if (!next && group && group.activeId.current === id) {
      group.activeId.current = null;
      group.closeActive.current = null;
      group.warmUntil.current = Date.now() + WARM_MS;
    }
    if (controlled === undefined) setUncontrolled(next);
  };

  const scheduleOpen = (immediate = false, event?: Event) => {
    ensureGuards();
    cancel();
    if (open) return;
    const warm = group
      ? group.activeId.current !== null || Date.now() < group.warmUntil.current
      : false;
    const wait = immediate || warm ? 0 : (group?.delay ?? 350);
    if (wait === 0) setOpen(true, "trigger-hover", event);
    else timer.current = setTimeout(() => setOpen(true, "trigger-hover", event), wait);
  };

  const scheduleClose = (grace = LEAVE_MS) => {
    cancel();
    timer.current = setTimeout(() => {
      if (
        !triggerRef.current?.matches(":hover, :focus-within") &&
        !popupRef.current?.matches(":hover, :focus-within")
      )
        setOpen(false, "trigger-hover");
    }, grace);
  };

  return (
    <TooltipContext
      value={{ id, open, triggerRef, popupRef, setOpen, scheduleOpen, scheduleClose, cancel }}
    >
      {children}
    </TooltipContext>
  );
}

export interface TooltipTriggerProps extends ComponentProps<"button"> {
  render?: ReactElement<Record<string, unknown>>;
  closeOnClick?: boolean;
  nativeButton?: boolean;
}

export function TooltipTrigger({
  render,
  closeOnClick = true,
  nativeButton: _n,
  ref,
  ...props
}: TooltipTriggerProps) {
  const ctx = use(TooltipContext);
  const triggerProps: Record<string, unknown> = {
    ...props,
    ref: mergeRefs(ctx?.triggerRef as Ref<HTMLElement>, ref as Ref<HTMLElement>),
    "aria-describedby": props["aria-describedby"] ?? (ctx?.open ? ctx.id : undefined),
    onPointerEnter: (e: React.PointerEvent<HTMLButtonElement>) => {
      props.onPointerEnter?.(e);
      if (!pointerStill) ctx?.scheduleOpen(false, e.nativeEvent);
    },
    onPointerLeave: (e: React.PointerEvent<HTMLButtonElement>) => {
      props.onPointerLeave?.(e);
      ctx?.scheduleClose();
    },
    onPointerDown: (e: React.PointerEvent<HTMLButtonElement>) => {
      props.onPointerDown?.(e);
      if (closeOnClick) ctx?.setOpen(false, "trigger-press", e.nativeEvent);
    },
    onFocus: (e: React.FocusEvent<HTMLButtonElement>) => {
      props.onFocus?.(e);
      if (e.currentTarget.matches(":focus-visible")) ctx?.scheduleOpen(true, e.nativeEvent);
    },
    onBlur: (e: React.FocusEvent<HTMLButtonElement>) => {
      props.onBlur?.(e);
      ctx?.scheduleClose(0);
    },
  };
  if (render && isValidElement<Record<string, unknown>>(render))
    return mergeElement(render, triggerProps);
  return <button type="button" {...(triggerProps as ComponentProps<"button">)} />;
}

export interface TooltipContentProps extends Omit<ComponentProps<"div">, "className"> {
  side?: Side;
  align?: Align;
  sideOffset?: number;
  alignOffset?: number;
  anchor?: Element | null;
  className?: string;
}

export function TooltipContent({
  side = "top",
  align = "center",
  sideOffset = 6,
  alignOffset: _ao,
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

  useLayoutEffect(() => {
    if (open) {
      ensureAnchorStyles();
      showAnchored(localRef.current, anchor ?? ctx?.triggerRef.current ?? null);
    } else hideAnchored(localRef.current);
  }, [open, anchor, ctx]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        ctx?.setOpen(false, "escape-key", e);
      }
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [open, ctx]);

  if (!open) return null;
  return (
    <div
      ref={mergeRefs(ctx?.popupRef as Ref<HTMLDivElement>, localRef, ref)}
      id={ctx?.id}
      popover="hint"
      role="tooltip"
      data-slot="tooltip-content"
      data-surface="artifact"
      data-pe-anchored=""
      data-side={side}
      style={anchorVars(side, align, sideOffset, undefined, style)}
      className={cn("float-surface z-popup t-small text-ink", className)}
      onPointerEnter={(e) => {
        ctx?.cancel();
        onPointerEnter?.(e);
      }}
      onPointerLeave={(e) => {
        ctx?.scheduleClose();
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
      children: ReactElement<Record<string, unknown>>;
      side?: Side;
      align?: Align;
      keep?: boolean;
    }
  | { content?: never; children: ReactNode; side?: Side; align?: Align; label?: string };

export function TooltipHint(props: TooltipHintProps) {
  if ("content" in props) {
    const { content, children, side, align, keep } = props;
    const empty = content === null || content === undefined || content === "" || content === false;
    if (empty && !keep) return children;
    const el =
      typeof content === "string" && isValidElement<Record<string, unknown>>(children)
        ? cloneElement(children, {
            "aria-description": children.props["aria-description"] ?? content,
          })
        : children;
    return (
      <Tooltip>
        <TooltipTrigger render={el} />
        {!empty ? (
          <TooltipContent side={side} align={align}>
            {content}
          </TooltipContent>
        ) : null}
      </Tooltip>
    );
  }
  return (
    <Toggletip side={props.side ?? "bottom"} align={props.align ?? "start"} label={props.label}>
      {props.children}
    </Toggletip>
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
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    ensureGuards();
    const el = popupRef.current;
    if (!el) return;
    const onToggle = (e: Event) => setOpen((e as ToggleEvent).newState === "open");
    el.addEventListener("toggle", onToggle);
    return () => {
      clearTimeout(timer.current);
      el.removeEventListener("toggle", onToggle);
    };
  }, []);

  const show = () => {
    clearTimeout(timer.current);
    showAnchored(popupRef.current, triggerRef.current);
  };
  const hideSoon = () => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      if (
        !triggerRef.current?.matches(":hover, :focus-within") &&
        !popupRef.current?.matches(":hover, :focus-within")
      )
        hideAnchored(popupRef.current);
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
          if (!pointerStill) timer.current = setTimeout(show, 350);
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
        data-pe-anchored=""
        data-side={side}
        style={anchorVars(side, align, 6)}
        className="float-surface z-popup t-small text-ink"
        onPointerEnter={() => clearTimeout(timer.current)}
        onPointerLeave={hideSoon}
      >
        <TooltipProvider delay={0}>{children}</TooltipProvider>
      </div>
    </>
  );
}

export function SvgTip({ content }: { content: ReactNode }) {
  const metaRef = useRef<SVGMetadataElement | null>(null);
  const [svgEl, setSvgEl] = useState<SVGElement | null>(null);
  const [open, setOpen] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    ensureGuards();
    const target = metaRef.current?.parentElement;
    if (!(target instanceof SVGElement)) return;
    setSvgEl(target);
    const manageReach = !target.hasAttribute("data-subject");
    const attrs = [
      "data-svg-tip",
      "tabindex",
      "aria-description",
      ...(manageReach ? ["data-reach"] : []),
    ] as const;
    const prev = attrs.map((a) => [a, target.getAttribute(a)] as const);
    target.setAttribute("data-svg-tip", "");
    if (target.getAttribute("tabindex") === null) target.setAttribute("tabindex", "0");
    if (typeof content === "string") target.setAttribute("aria-description", content);
    if (manageReach) target.setAttribute("data-reach", "rest");

    const setReach = (v: string) => manageReach && target.setAttribute("data-reach", v);
    const hide = () => {
      clearTimeout(timer.current);
      timer.current = setTimeout(() => setOpen(false), LEAVE_MS);
    };
    const evts: readonly [string, EventListener][] = [
      [
        "pointerenter",
        () => {
          setReach("hover");
          if (!pointerStill) {
            clearTimeout(timer.current);
            timer.current = setTimeout(() => setOpen(true), 350);
          }
        },
      ],
      [
        "pointerleave",
        () => {
          setReach(target.matches(":focus") ? "focus" : "rest");
          hide();
        },
      ],
      [
        "focus",
        () => {
          setReach("focus");
          clearTimeout(timer.current);
          setOpen(true);
        },
      ],
      [
        "blur",
        () => {
          setReach("rest");
          hide();
        },
      ],
      [
        "pointerdown",
        () => {
          clearTimeout(timer.current);
          setOpen(false);
        },
      ],
    ];
    for (const [k, fn] of evts) target.addEventListener(k, fn);
    return () => {
      clearTimeout(timer.current);
      for (const [k, fn] of evts) target.removeEventListener(k, fn);
      for (const [k, v] of prev) v === null ? target.removeAttribute(k) : target.setAttribute(k, v);
    };
  }, [content]);

  return (
    <>
      <metadata ref={metaRef} />
      {open && svgEl?.ownerDocument.body
        ? createPortal(
            <Tooltip open={open} onOpenChange={setOpen}>
              <TooltipContent
                anchor={svgEl}
                onPointerEnter={() => clearTimeout(timer.current)}
                onPointerLeave={() => {
                  clearTimeout(timer.current);
                  timer.current = setTimeout(() => setOpen(false), LEAVE_MS);
                }}
              >
                {content}
              </TooltipContent>
            </Tooltip>,
            svgEl.ownerDocument.body,
          )
        : null}
    </>
  );
}
