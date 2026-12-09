import {
  Activity,
  createContext,
  isValidElement,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { ChevronDown, ChevronLeft, ChevronRight, ChevronUp, type LucideIcon } from "lucide-react";
import {
  Group,
  Panel,
  Separator,
  usePanelRef,
  type Layout,
  type LayoutChangedMeta,
} from "react-resizable-panels";
import { cn } from "../../lib/utils";
import { Button, type ButtonProps } from "./button";
import { SPLIT_FLOOR } from "./layout-graph";
import { move, piece } from "./move";
import { TooltipHint } from "./tooltip";

export type PaneSide = "start" | "end";
export type Ground = "page" | "artifact" | "recess" | "document" | "support" | "desk" | "sheet";

export interface PaneItem {
  label: string;
  icon?: LucideIcon;
  press: NonNullable<ButtonProps["onPress"]>;
  refusal?: string | null;
  busy?: boolean;
  href?: string;
  reveals?: string;
}
export interface PaneSlots {
  head?: readonly PaneItem[];
  foot?: readonly PaneItem[];
}
export interface PaneRail {
  title: string;
  collapseBelow?: number;
  refusal?: string;
  expands?: string;
  slots?: PaneSlots;
}
export interface PaneCollapseSpec {
  collapsed: PaneSide | null;
  onCollapsedChange: (side: PaneSide | null) => void;
  start?: PaneRail;
  end?: PaneRail;
}
export interface PaneSizeSpec {
  defaultSize: number;
  size?: number;
  onSizeChange?: (size: number) => void;
  minSize: number;
  maxSize?: number;
  minOtherSize?: number;
  collapse?: PaneCollapseSpec;
}
export interface PaneSolved {
  mode: "fit" | "stack" | "rail";
  size?: number;
  floor?: number;
  folded: PaneSide | null;
}
export interface PaneSplitProps {
  id?: string;
  axis: "horizontal" | "vertical";
  start: ReactNode;
  end: ReactNode;
  resize?: PaneSizeSpec & { target: PaneSide };
  grow?: boolean;
  solved?: PaneSolved;
  resizeReveal?: "interaction";
  ground?: Ground;
}

type FloorLease = { open: number; compact: number };
const PaneMinimum = createContext<((floor: FloorLease | null) => void) | null>(null);
const KEY_STEP = 16;
const opposite = (s: PaneSide): PaneSide => (s === "start" ? "end" : "start");
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const reaches = (t: EventTarget | null) =>
  t instanceof Element && !t.closest("[data-slot='pane-rail'], [data-slot='pane-aside']");
const chevronFor = (axis: "horizontal" | "vertical", dir: PaneSide): LucideIcon =>
  axis === "horizontal"
    ? dir === "start"
      ? ChevronLeft
      : ChevronRight
    : dir === "start"
      ? ChevronUp
      : ChevronDown;
const tokenPx = (el: Element | null, name: string, fallback: number) => {
  if (!el || typeof getComputedStyle !== "function") return fallback;
  const v = parseFloat(getComputedStyle(el).getPropertyValue(name));
  return Number.isFinite(v) && v > 0 ? v : fallback;
};
const hasBox = (el: Element | null) => {
  if (!el) return false;
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0;
};

const LIP_BTN =
  "[&_[data-slot=pane-rail]]:flex [&_[data-slot=pane-rail]]:min-h-0 [&_[data-slot=pane-rail]]:min-w-0 [&_[data-slot=pane-rail]]:flex-1 [&_[data-slot=pane-rail]]:items-center [&_[data-slot=pane-rail]]:justify-center [&_[data-slot=pane-rail]]:gap-1 [&_[data-slot=pane-rail]]:rounded-none [&_[data-slot=pane-rail]]:p-0";
const ASIDE_BTN =
  "[&_[data-slot=pane-aside]]:size-4 [&_[data-slot=pane-aside]]:min-h-0 [&_[data-slot=pane-aside]]:min-w-0 [&_[data-slot=pane-aside]]:p-0 [&_[data-slot=pane-aside]]:text-ink-mute hover:[&_[data-slot=pane-aside]]:text-ink focus-visible:[&_[data-slot=pane-aside]]:text-ink";

/** Stops horizontal floor propagation upward so nested tools do not hold outer docks wide. */
export function PaneFloorBoundary({ children }: { children: ReactNode }) {
  return <PaneMinimum value={null}>{children}</PaneMinimum>;
}

/** Rotated or horizontal rail title matching open pane heading typography. */
export function PaneRailTitle({
  title,
  orientation,
  refused,
}: {
  title: string;
  orientation: "horizontal" | "vertical";
  refused?: boolean;
}) {
  return (
    <span
      data-slot="pane-rail-title"
      data-disabled={refused ? "" : undefined}
      className={cn(
        "t-small font-semibold tracking-[-0.01em] whitespace-nowrap",
        refused ? "text-ink-mute" : "text-ink",
        orientation === "vertical" ? "[writing-mode:vertical-rl]" : "min-w-0 truncate",
      )}
    >
      {title}
    </span>
  );
}

/** Internal slot renderer shared by open `Pane` head/foot and folded `PaneSplit` lips. */
export function PaneSlot({
  at,
  items,
  rail,
}: {
  at: "head" | "foot";
  items?: readonly PaneItem[];
  rail?: "horizontal" | "vertical";
}) {
  if (!items?.length) return null;
  const kind = rail ? "quiet" : at === "foot" ? "framed" : "quiet";
  return (
    <div
      data-slot="pane-slot"
      data-at={at}
      className={cn(
        "flex items-center",
        rail
          ? rail === "vertical"
            ? "flex-col"
            : "flex-row"
          : at === "foot"
            ? "gap-[calc(var(--gutter)/2)] p-[calc(var(--gutter)/2)] [&>*]:min-w-0 [&>*]:flex-1"
            : "gap-1",
      )}
    >
      {items.map((item) => (
        <Button
          key={item.label}
          kind={kind}
          label={item.label}
          icon={item.icon}
          onPress={item.press}
          refusal={item.refusal}
          busy={item.busy}
          href={item.href}
          data-reveals={item.reveals}
        >
          {rail ? (
            item.icon ? null : (
              <PaneRailTitle title={item.label} orientation={rail} refused={item.refusal != null} />
            )
          ) : (
            item.label
          )}
        </Button>
      ))}
    </div>
  );
}

/** Binary resizable split with responsive folding, named lips, and external solver support. */
export function PaneSplit({
  id,
  axis,
  start,
  end,
  resize,
  solved,
  resizeReveal,
  ground,
}: PaneSplitProps) {
  const splitKey = id ?? useId();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const sepRef = useRef<HTMLDivElement | null>(null);
  const startRef = usePanelRef();
  const endRef = usePanelRef();
  const parentReport = useContext(PaneMinimum);

  const [measuredWidth, setMeasuredWidth] = useState(0);
  const [internalSize, setInternalSize] = useState(resize?.defaultSize ?? SPLIT_FLOOR[axis]);
  const [lastFocused, setLastFocused] = useState<PaneSide | null>(null);
  const [expandedWhileTight, setExpandedWhileTight] = useState(false);
  const [hasPicture, setHasPicture] = useState(false);
  const [childFloors, setChildFloors] = useState<Partial<Record<PaneSide, FloorLease>>>({});
  const leaseTimers = useRef<Partial<Record<PaneSide, number>>>({});

  const reporters = useMemo(() => {
    const make = (side: PaneSide) => (floor: FloorLease | null) => {
      if (leaseTimers.current[side]) {
        clearTimeout(leaseTimers.current[side]);
        delete leaseTimers.current[side];
      }
      if (floor == null) {
        leaseTimers.current[side] = window.setTimeout(() => {
          delete leaseTimers.current[side];
          setChildFloors((p) => (side in p ? { ...p, [side]: undefined } : p));
        }, 0);
        return;
      }
      setChildFloors((p) =>
        p[side]?.open === floor.open && p[side]?.compact === floor.compact
          ? p
          : { ...p, [side]: floor },
      );
    };
    return { start: make("start"), end: make("end") };
  }, []);

  const bothSides = start != null && end != null;
  const target = resize?.target ?? "start";
  const other = opposite(target);
  const collapse = resize?.collapse;
  const effectiveMinSize = resize
    ? Math.max(resize.minSize, childFloors[target]?.compact ?? 0, solved?.floor ?? 0)
    : SPLIT_FLOOR[axis];
  const effectiveMinOtherSize = resize
    ? Math.max(resize.minOtherSize ?? SPLIT_FLOOR[axis], childFloors[other]?.compact ?? 0)
    : SPLIT_FLOOR[axis];
  const railPx = tokenPx(rootRef.current, "--control-h", 24);
  const gutterPx = tokenPx(rootRef.current, "--gutter", 8);

  useLayoutEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    setHasPicture(el.querySelector("[data-picture]") != null);
    if (solved || axis !== "horizontal" || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver((entries) => {
      for (const {
        contentRect: { width, height },
      } of entries)
        if (width > 0 && height > 0) setMeasuredWidth(width);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [axis, solved, bothSides]);

  const minOpenWidth = effectiveMinSize + effectiveMinOtherSize + gutterPx;
  const tight =
    !solved &&
    axis === "horizontal" &&
    bothSides &&
    measuredWidth > 0 &&
    measuredWidth < minOpenWidth;
  useEffect(() => {
    if (!tight && expandedWhileTight) setExpandedWhileTight(false);
  }, [tight, expandedWhileTight]);

  useEffect(() => {
    if (!parentReport || solved || !bothSides) return;
    if (axis === "horizontal") {
      const compact =
        collapse?.start || collapse?.end
          ? Math.min(effectiveMinSize, effectiveMinOtherSize) + railPx + gutterPx
          : minOpenWidth;
      parentReport({ open: minOpenWidth, compact });
    } else {
      const open = Math.max(childFloors.start?.open ?? 0, childFloors.end?.open ?? 0);
      const compact = Math.max(childFloors.start?.compact ?? 0, childFloors.end?.compact ?? 0);
      if (open > 0 || compact > 0) parentReport({ open, compact });
    }
    return () => parentReport(null);
  }, [
    parentReport,
    solved,
    bothSides,
    axis,
    collapse?.start,
    collapse?.end,
    effectiveMinSize,
    effectiveMinOtherSize,
    minOpenWidth,
    railPx,
    gutterPx,
    childFloors.start,
    childFloors.end,
  ]);

  let stacked = false;
  let folded: PaneSide | null = null;
  let autoFolded = false;
  if (solved) {
    stacked = solved.mode === "stack";
    folded = solved.folded;
  } else if (collapse?.collapsed) {
    folded = collapse.collapsed;
  } else if (tight) {
    if (expandedWhileTight || (!collapse?.start && !collapse?.end)) stacked = true;
    else {
      const yieldSide = lastFocused ? opposite(lastFocused) : null;
      folded =
        yieldSide && collapse?.[yieldSide]
          ? yieldSide
          : collapse?.[target]
            ? target
            : collapse?.[other]
              ? other
              : null;
      autoFolded = folded != null;
    }
  }

  const controlledSize = solved?.size ?? resize?.size;
  const activeSize = controlledSize ?? internalSize;
  const sizeRef = useRef(activeSize);
  sizeRef.current = activeSize;
  const targetRef = target === "start" ? startRef : endRef;

  const tryImperative = (fn: () => void) => {
    if (!hasBox(rootRef.current)) return;
    try {
      fn();
    } catch {
      /* detached or unmeasured group */
    }
  };

  useLayoutEffect(() => {
    if (!resize || stacked || !bothSides) return;
    tryImperative(() => {
      if (folded === "start") startRef.current?.collapse();
      else if (startRef.current?.isCollapsed()) startRef.current?.expand();
      if (folded === "end") endRef.current?.collapse();
      else if (endRef.current?.isCollapsed()) endRef.current?.expand();
      if (folded == null && controlledSize != null) {
        const cur = targetRef.current?.getSize().inPixels;
        if (cur == null || Math.abs(cur - controlledSize) >= 1)
          targetRef.current?.resize(controlledSize);
      }
    });
  }, [folded, controlledSize, resize, stacked, bothSides, startRef, endRef, targetRef]);

  const fold = (side: PaneSide, focusLip = false) => {
    collapse?.onCollapsedChange(side);
    if (focusLip)
      queueMicrotask(() =>
        rootRef.current
          ?.querySelector<HTMLElement>("[data-slot='pane-lip'] [data-slot='pane-rail']")
          ?.focus({ preventScroll: true }),
      );
  };

  const expand = (side: PaneSide) => {
    if (autoFolded && collapse?.[side] && !collapse?.[opposite(side)]) setExpandedWhileTight(true);
    collapse?.onCollapsedChange(null);
  };

  const commitSize = (px: number) => {
    if (!resize) return;
    const rounded = Math.round(clamp(px, effectiveMinSize, resize.maxSize ?? Infinity));
    sizeRef.current = rounded;
    setInternalSize(rounded);
    resize.onSizeChange?.(rounded);
  };

  // Capture-phase keydown preempts react-resizable-panels' built-in 10% step with our 16px + Home + collapseBelow rules.
  const keyHandlerRef = useRef<(e: globalThis.KeyboardEvent) => void>(() => {});
  keyHandlerRef.current = (e) => {
    if (!resize) return;
    if (e.key === "Home") {
      e.preventDefault();
      e.stopImmediatePropagation();
      if (folded != null) collapse?.onCollapsedChange(null);
      tryImperative(() => targetRef.current?.resize(resize.defaultSize));
      commitSize(resize.defaultSize);
      return;
    }
    const h = axis === "horizontal";
    const step = h
      ? e.key === "ArrowRight"
        ? KEY_STEP
        : e.key === "ArrowLeft"
          ? -KEY_STEP
          : 0
      : e.key === "ArrowDown"
        ? KEY_STEP
        : e.key === "ArrowUp"
          ? -KEY_STEP
          : 0;
    if (!step) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    const requested = sizeRef.current + (target === "end" ? -step : step);
    const rail = collapse?.[target];
    if (rail && requested < (rail.collapseBelow ?? effectiveMinSize)) {
      fold(target);
      return;
    }
    if (folded != null) collapse?.onCollapsedChange(null);
    const next = clamp(requested, effectiveMinSize, resize.maxSize ?? Infinity);
    tryImperative(() => targetRef.current?.resize(next));
    commitSize(next);
  };

  useEffect(() => {
    const el = sepRef.current;
    if (!el || !resize || stacked || !bothSides) return;
    const listener = (e: globalThis.KeyboardEvent) => keyHandlerRef.current(e);
    el.addEventListener("keydown", listener, true);
    return () => el.removeEventListener("keydown", listener, true);
  }, [resize, stacked, bothSides]);

  const onLayoutChanged = (_layout: Layout, meta: LayoutChangedMeta) => {
    if (!meta.isUserInteraction || !resize) return;
    if (collapse?.start && startRef.current?.isCollapsed()) {
      if (folded !== "start") collapse.onCollapsedChange("start");
      return;
    }
    if (collapse?.end && endRef.current?.isCollapsed()) {
      if (folded !== "end") collapse.onCollapsedChange("end");
      return;
    }
    if (folded != null) collapse?.onCollapsedChange(null);
    const px = targetRef.current?.getSize().inPixels;
    if (px != null && Number.isFinite(px) && px > 0) commitSize(px);
  };

  const effectiveAxis: "horizontal" | "vertical" = stacked ? "vertical" : axis;
  const horizontal = effectiveAxis === "horizontal";
  const rootAttrs = {
    "data-slot": "pane-split",
    "data-layout-split": id,
    "data-axis": effectiveAxis,
    "data-pane-folded": folded ?? undefined,
    "data-pane-stacked": stacked ? "" : undefined,
    "data-pane-min-size": resize ? effectiveMinSize : undefined,
    "data-pane-min-other-size": resize ? effectiveMinOtherSize : undefined,
    "data-pane-target": resize?.target,
    "data-surface": ground ?? "page",
  } as const;

  const sideBody = (side: PaneSide, child: ReactNode, isFolded: boolean) => {
    const support =
      bothSides &&
      ground == null &&
      (resize
        ? side === resize.target
        : !(isValidElement<{ grow?: boolean }>(child) && child.props.grow));
    return (
      <div
        data-pane-side={side}
        data-surface={support ? "support" : undefined}
        className={cn("flex size-full min-h-0 min-w-0 flex-col", isFolded && "hidden")}
        onFocusCapture={(e) => {
          if (reaches(e.target)) setLastFocused(side);
        }}
        onPointerDownCapture={(e) => {
          if (reaches(e.target)) setLastFocused(side);
        }}
        {...(collapse?.[side] && id && !isFolded
          ? piece(`pane:${id}-${side}`, { travel: "reveal", home: `lip:${id}-${side}` })
          : {})}
      >
        <PaneMinimum value={reporters[side]}>
          <Activity mode={!autoFolded && isFolded ? "hidden" : "visible"}>{child}</Activity>
        </PaneMinimum>
      </div>
    );
  };

  if (!bothSides) {
    const present: PaneSide | null = start != null ? "start" : end != null ? "end" : null;
    return (
      <div ref={rootRef} {...rootAttrs} className="flex size-full min-h-0 min-w-0 flex-col">
        {present ? sideBody(present, start ?? end, false) : null}
      </div>
    );
  }

  if (!resize || stacked) {
    return (
      <div
        ref={rootRef}
        {...rootAttrs}
        className={cn(
          "flex size-full min-h-0 min-w-0 gap-(--gutter)",
          horizontal ? "flex-row" : "flex-col",
        )}
      >
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          {sideBody("start", start, false)}
        </div>
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">{sideBody("end", end, false)}</div>
      </div>
    );
  }

  const renderPanel = (side: PaneSide, child: ReactNode) => {
    const isTarget = side === target;
    const isFolded = folded === side;
    const rail = collapse?.[side];
    const minPx = isTarget ? effectiveMinSize : effectiveMinOtherSize;
    const titleDir: "horizontal" | "vertical" = horizontal ? "vertical" : "horizontal";
    const ExpandIcon = chevronFor(effectiveAxis, opposite(side));
    return (
      <Panel
        id={`${splitKey}:${side}`}
        panelRef={side === "start" ? startRef : endRef}
        groupResizeBehavior={isTarget ? "preserve-pixel-size" : "preserve-relative-size"}
        defaultSize={isTarget ? activeSize : undefined}
        minSize={minPx}
        maxSize={isTarget ? resize.maxSize : undefined}
        collapsible={rail != null}
        collapsedSize={rail ? railPx : undefined}
        collapsedThreshold={rail ? Math.max(1, minPx - (rail.collapseBelow ?? minPx)) : undefined}
        className="flex min-h-0 min-w-0 flex-col"
      >
        {isFolded && rail ? (
          <div
            data-slot="pane-lip"
            data-axis={effectiveAxis}
            className={cn(
              "flex size-full min-h-0 min-w-0 items-center justify-center border border-(--pe-edge) bg-(--pe-surface,var(--pe-page))",
              LIP_BTN,
              horizontal
                ? "w-(--control-h) flex-col [&_[data-slot=pane-rail]]:w-full [&_[data-slot=pane-rail]]:flex-col [&_[data-slot=pane-rail]]:py-1"
                : "h-(--control-h) flex-row [&_[data-slot=pane-rail]]:h-full [&_[data-slot=pane-rail]]:flex-row [&_[data-slot=pane-rail]]:px-1",
            )}
            {...(id
              ? piece(`lip:${id}-${side}`, { travel: "reveal", home: `aside:${id}-${side}` })
              : {})}
          >
            <PaneSlot at="head" items={rail.slots?.head} rail={titleDir} />
            <Button
              kind="quiet"
              label={`Expand ${rail.title}`}
              refusal={rail.refusal}
              aria-expanded={false}
              data-slot="pane-rail"
              data-axis={effectiveAxis}
              data-pane-rail-side={side}
              data-pane-rail-split={id}
              data-expands={rail.expands}
              onPress={() => void move("unfold", () => expand(side))}
            >
              <ExpandIcon className="size-4 shrink-0" aria-hidden="true" />
              <PaneRailTitle
                title={rail.title}
                orientation={titleDir}
                refused={rail.refusal != null}
              />
            </Button>
            <PaneSlot at="foot" items={rail.slots?.foot} rail={titleDir} />
          </div>
        ) : null}
        {sideBody(side, child, isFolded)}
      </Panel>
    );
  };

  return (
    <Group
      elementRef={rootRef}
      orientation={effectiveAxis}
      resizePreviewMode={hasPicture ? "separator" : "panel"}
      onLayoutChanged={onLayoutChanged}
      {...rootAttrs}
      className="size-full min-h-0 min-w-0"
    >
      {renderPanel("start", start)}
      <TooltipHint content="Drag or use arrow keys to resize · Home or double-click resets">
        <Separator
          elementRef={sepRef}
          data-slot="pane-resize"
          data-axis={effectiveAxis}
          data-reveal={resizeReveal}
          aria-label="Resize pane"
          disableDoubleClick
          onDoubleClick={() => {
            if (folded != null) collapse?.onCollapsedChange(null);
            tryImperative(() => targetRef.current?.resize(resize.defaultSize));
            commitSize(resize.defaultSize);
          }}
          className={cn(
            "group relative flex shrink-0 touch-none items-center justify-center outline-none",
            horizontal
              ? "w-(--gutter) cursor-col-resize flex-col"
              : "h-(--gutter) cursor-row-resize flex-row",
          )}
        >
          <span
            data-slot="pane-resize-line"
            aria-hidden="true"
            className={cn(
              "pointer-events-none bg-line transition-colors duration-(--motion-control) ease-(--ease-settle) motion-reduce:transition-none group-hover:bg-ink-2 group-focus-visible:bg-ink-2 group-data-[separator=hover]:bg-ink-2 group-data-[separator=active]:bg-ink",
              horizontal ? "h-full w-px" : "h-px w-full",
            )}
          />
          <span
            data-slot="pane-resize-grip"
            data-corner="center"
            aria-hidden="true"
            className={cn(
              "pointer-events-none absolute bg-line-2 transition-opacity duration-(--motion-control) ease-(--ease-settle) motion-reduce:transition-none",
              horizontal ? "h-(--control-h) w-px" : "h-px w-(--control-h)",
            )}
          />
          {(["start", "end"] as const).map((side) => {
            const rail = horizontal && folded == null ? collapse?.[side] : undefined;
            if (!rail) return null;
            return (
              <span
                key={side}
                className={cn(
                  "pointer-events-auto absolute left-1/2 -translate-x-1/2",
                  side === "start"
                    ? "bottom-[calc(50%+var(--control-h)/2+2px)]"
                    : "top-[calc(50%+var(--control-h)/2+2px)]",
                  ASIDE_BTN,
                )}
                onPointerDown={(e) => e.stopPropagation()}
                onDoubleClick={(e) => e.stopPropagation()}
              >
                <Button
                  kind="quiet"
                  label={`Fold ${rail.title}`}
                  icon={chevronFor(effectiveAxis, side)}
                  aria-expanded={true}
                  data-slot="pane-aside"
                  data-side={side}
                  onPress={() =>
                    void move("unfold", () =>
                      fold(
                        side,
                        Boolean(document.activeElement?.matches("[data-slot='pane-aside']")),
                      ),
                    )
                  }
                  {...(id ? piece(`aside:${id}-${side}`) : {})}
                />
              </span>
            );
          })}
        </Separator>
      </TooltipHint>
      {renderPanel("end", end)}
    </Group>
  );
}
