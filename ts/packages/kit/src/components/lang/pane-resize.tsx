import {
  Activity,
  createContext,
  isValidElement,
  useCallback,
  useContext,
  useEffect,
  useInsertionEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
} from "react";

import { ChevronDown, ChevronLeft, ChevronRight, ChevronUp, type LucideIcon } from "lucide-react";

import { Button, type ButtonProps } from "./button";
import { move, piece } from "./move";
import { tv } from "../../lib/tv";
import { TooltipHint } from "./tooltip";
import "./pane.css";

export type PaneSide = "start" | "end";
/** A pane inside a graph layout can ask the layout to reveal another pane by id. */
export const PaneReveal = createContext<(pane: string) => void>(() => {});
export const useRevealPane = () => useContext(PaneReveal);
/** The planes lang.css draws. A frame picks its panes' ground and its splits' own ground from these. */
export type Ground = "page" | "artifact" | "recess" | "document" | "support" | "desk" | "sheet";
/** The same title treatment labels a physical rail and its measured page-map projection. */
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
      className={`${orientation === "vertical" ? "[writing-mode:vertical-rl]" : "min-w-0 truncate"} data-[disabled]:text-ink-mute`}
      data-disabled={refused || undefined}
    >
      {title}
    </span>
  );
}

/** One press a pane draws outside its body. `label` names it everywhere; a press that returns a
 * promise reports its failure at the control, as any kit button does. */
export interface PaneItem {
  label: string;
  icon?: LucideIcon;
  press: NonNullable<ButtonProps["onPress"]>;
  refusal?: string | null;
  busy?: boolean;
  /** A link's address: the item is an anchor, and a plain press still runs `press` in place. */
  href?: string;
  /** The pane this item brings into view: the layout's one reveal, which unfolds that pane only
   * when it is folded and leaves the rest to the fit. */
  reveals?: string;
}
/** What a pane draws outside its body: in its head and at its foot, in order. */
export interface PaneSlots {
  head?: readonly PaneItem[];
  foot?: readonly PaneItem[];
}

/** One slot's items. Open, each is labelled: quiet in the head, framed across the foot. On a
 * folded rail (`rail`, the rail title's orientation) each is its icon, or its title without one;
 * the label stays its accessible name and tooltip. */
export function PaneSlot({
  at,
  items,
  rail,
}: {
  at: keyof PaneSlots;
  items?: readonly PaneItem[];
  rail?: "horizontal" | "vertical";
}) {
  if (!items?.length) return null;
  return (
    <div data-slot="pane-slot" data-at={at}>
      {items.map((item) => (
        <Button
          key={item.label}
          kind={at === "foot" && !rail ? "framed" : "quiet"}
          label={item.label}
          icon={item.icon}
          refusal={item.refusal}
          busy={item.busy}
          onPress={item.press}
          href={item.href}
        >
          {!rail ? (
            item.label
          ) : item.icon ? undefined : (
            <PaneRailTitle title={item.label} orientation={rail} />
          )}
        </Button>
      ))}
    </div>
  );
}

/** What a folded side becomes: its rail, the title under an expand press, with the pane's head
 * slot above it and its foot slot below. Nothing else. */
export interface PaneRail {
  title: string;
  /** Requested sizes under this fold the side; unset, it is the side's floor (`minSize` for the
   * sized side, `minOtherSize` for the other). Between the two the side holds at its floor. */
  collapseBelow?: number;
  /** The rail stays drawn but its expand press is inert, and says why (nothing to open yet). */
  refusal?: string;
  /** The folded child's id (a pane id or a split id): focus finds the reopened side by it. */
  expands?: string;
  slots?: PaneSlots;
}

/** A chevron points the way the seam moves: toward the edge a side goes aside to, or back out. */
const CHEVRON = {
  horizontal: { start: ChevronLeft, end: ChevronRight },
  vertical: { start: ChevronUp, end: ChevronDown },
} as const;
const opposite = (side: PaneSide): PaneSide => (side === "start" ? "end" : "start");

/** The seam holds a folded side: its lip, one bordered press the side's length, the chevron back
 * out above the title. It grows out of the seam's put-aside glyph and is the pane's home. */
function Lip({
  split,
  side,
  axis,
  title,
  refusal,
  expands,
  expand,
}: Omit<PaneRail, "slots"> & {
  split?: string;
  side: PaneSide;
  axis: "horizontal" | "vertical";
  expand: () => void;
}) {
  return (
    <Button
      kind="quiet"
      label={`Expand ${title}`}
      icon={CHEVRON[axis][opposite(side)]}
      aria-expanded={false}
      data-slot="pane-rail"
      data-axis={axis}
      data-pane-rail-side={side}
      data-pane-rail-split={split}
      data-expands={expands}
      refusal={refusal}
      onClick={() => void move("unfold", expand)}
      {...(split &&
        piece(`lip:${split}-${side}`, { travel: "reveal", home: `aside:${split}-${side}` }))}
    >
      <PaneRailTitle
        title={title}
        orientation={axis === "horizontal" ? "vertical" : "horizontal"}
        refused={refusal != null}
      />
    </Button>
  );
}

/** Fold controls operate the seam without reaching the pane underneath. */
export const reaches = (event: { target: EventTarget | null }) =>
  !(
    event.target instanceof Element &&
    event.target.closest('[data-slot="pane-rail"], [data-slot="pane-aside"]')
  );

/** Folding is the split's, not the consumer's: one state names the folded side, so the shared
 * seam always keeps the other open, and either side folds only to its rail. A side folds when a
 * drag or the container takes it under its floor; the rail's press reopens it. */
export interface PaneCollapseSpec {
  collapsed: PaneSide | null;
  onCollapsedChange: (side: PaneSide | null) => void;
  start?: PaneRail;
  end?: PaneRail;
}

/** A lip is one control thick (24px comfort); its seam stays beside it, so a drag brings it back. */
const LIP = "var(--control-h)";

interface PaneSizeSpec {
  defaultSize: number;
  /** Controlled preference; container fitting never changes it. */
  size?: number;
  onSizeChange?: (size: number) => void;
  minSize: number;
  maxSize?: number;
  /** The other side's floor; unset, it is `minSize`, so no side is ever crushed to a sliver. */
  minOtherSize?: number;
  collapse?: PaneCollapseSpec;
}

/** A frame's solve for this seam. When given, the split draws it and only reports input. */
export interface PaneSolved {
  mode: "fit" | "stack" | "rail";
  size?: number;
  /** The frame's floor for the sized side: a resize under it folds, as the frame would. */
  floor?: number;
  folded: PaneSide | null;
}

function clampSize(size: number, spec: PaneSizeSpec, containerSize?: number) {
  const minimum = Math.max(1, spec.minSize);
  const containerMax =
    containerSize == null || containerSize <= 0
      ? Number.POSITIVE_INFINITY
      : Math.max(minimum, containerSize - Math.max(1, spec.minOtherSize ?? spec.minSize));
  const max = Math.min(spec.maxSize ?? Number.POSITIVE_INFINITY, containerMax);
  return Math.round(Math.max(minimum, Math.min(max, size)));
}

function usePaneSize(spec: PaneSizeSpec & { target: PaneSide }) {
  const [internalSize, setInternalSize] = useState(spec.defaultSize);
  const [available, setAvailable] = useState(0);
  const chosen = spec.collapse?.collapsed ?? null;
  const other: PaneSide = spec.target === "start" ? "end" : "start";
  const lastOpen = useRef(chosen ? opposite(chosen) : other);
  const previous = useRef(chosen);
  if (previous.current !== chosen) {
    lastOpen.current = chosen ? opposite(chosen) : (previous.current ?? lastOpen.current);
    previous.current = chosen;
  }
  const exclusive = available > 0 && available < spec.minSize + (spec.minOtherSize ?? spec.minSize);
  const paired = spec.collapse?.start != null && spec.collapse.end != null;
  const collapsed = chosen ?? (exclusive && paired ? opposite(lastOpen.current) : null);

  // Container fitting never persists: a small window must not overwrite the chosen size.
  const fit = useCallback((containerSize: number) => setAvailable(containerSize), []);

  const fold = (side: PaneSide) => {
    lastOpen.current = opposite(side);
    if (collapsed !== side) spec.collapse?.onCollapsedChange(side);
  };
  const expand = (side: PaneSide) => {
    lastOpen.current = side;
    spec.collapse?.onCollapsedChange(exclusive && paired ? opposite(side) : null);
  };
  const resizeTo = (requested: number, containerSize?: number) => {
    const own = spec.collapse?.[spec.target];
    if (own && requested < (own.collapseBelow ?? spec.minSize)) return fold(spec.target);
    const rest = spec.collapse?.[other];
    if (
      rest &&
      containerSize != null &&
      containerSize > 0 &&
      containerSize - requested < (rest.collapseBelow ?? spec.minOtherSize ?? spec.minSize)
    )
      return fold(other);

    if (exclusive && paired) return expand(spec.target);
    if (collapsed) expand(collapsed);
    const next = clampSize(requested, spec, containerSize);
    setInternalSize(next);
    spec.onSizeChange?.(next);
  };

  return {
    collapsed,
    other,
    renderedSize: clampSize(spec.size ?? internalSize, spec, available),
    fold,
    expand,
    focus: (side: PaneSide) => {
      lastOpen.current = side;
    },
    preferredFold: () => opposite(lastOpen.current),
    resizeTo,
    fit,
    reset: () => resizeTo(spec.defaultSize),
  };
}

function usePaneFit(
  ref: React.RefObject<HTMLDivElement | null>,
  measure: (rect: DOMRectReadOnly) => void,
  minimumWidth: number,
) {
  const measureRef = useRef(measure);
  measureRef.current = measure;
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    measureRef.current(el.getBoundingClientRect());
    if (typeof ResizeObserver === "undefined") return; // jsdom — the initial measure is all there is
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) measureRef.current(entry.contentRect);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref, minimumWidth]);
}

/** Keep drawing buffers and projection observers at their committed layout until release. */
function holdPictures(
  split: HTMLElement | null,
  axis: "horizontal" | "vertical",
  growth: number,
  resize: (size: number) => number,
) {
  const pictures = [...(split?.querySelectorAll<HTMLElement>("[data-picture]") ?? [])]
    .filter((node) => !node.parentElement?.closest("[data-picture]"))
    .flatMap((node) => {
      const { clientWidth: width, clientHeight: height } = node;
      if (!width || !height) return [];
      const style = node.style.cssText;
      const sign = split?.firstElementChild?.contains(node) ? growth : -growth;
      return [{ node, width, height, style, sign }];
    });
  for (const { node, width, height } of pictures) {
    node.style.cssText += `;width:${width}px;height:${height}px;flex:none;transform-origin:top left`;
    node.dataset.paneResizing = "";
  }
  let frame = 0;
  return (size?: number) => {
    if (frame) cancelAnimationFrame(frame);
    if (size == null) {
      for (const { node, style } of pictures) {
        node.style.cssText = style;
        delete node.dataset.paneResizing;
      }
    } else
      frame = requestAnimationFrame(() => {
        const delta = resize(size);
        for (const { node, width, height, sign } of pictures)
          node.style.scale = `${1 + (axis === "horizontal" ? (delta * sign) / width : 0)} ${1 + (axis === "vertical" ? (delta * sign) / height : 0)}`;
      });
  };
}

interface PaneResizeHandleProps {
  axis: "horizontal" | "vertical";
  split: React.RefObject<HTMLDivElement | null>;
  state: ReturnType<typeof usePaneSize>;
  spec: PaneSizeSpec & { target: PaneSide };
  containerSize: () => number | undefined;
  reveal?: "interaction";
}

function PaneResizeHandle({
  axis,
  split,
  state,
  spec,
  containerSize,
  reveal,
}: PaneResizeHandleProps) {
  const value = state.renderedSize,
    growth = spec.target === "start" ? 1 : -1;
  const onResize = (requested: number, container: number | undefined, commit: boolean) => {
    // Restore the committed size before a refused/no-op commit can strand the preview.
    const size = commit ? value : clampSize(requested, spec, container);
    split.current?.style.setProperty("--pane-size", `${size}px`);
    if (commit) state.resizeTo(requested, container);
    return size;
  };
  const drag = useRef<{
    point: number;
    size: number;
    latest: number;
    container: number | undefined;
    paint: ReturnType<typeof holdPictures>;
  } | null>(null);
  useEffect(() => () => drag.current?.paint(), []);
  const coordinate = (event: Pick<PointerEvent<HTMLDivElement>, "clientX" | "clientY">) =>
    axis === "horizontal" ? event.clientX : event.clientY;

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    event.currentTarget.dataset.dragging = "";
    const container = containerSize(),
      startValue =
        state.collapsed === spec.target
          ? spec.minSize
          : state.collapsed != null && container != null
            ? container - (spec.minOtherSize ?? spec.minSize)
            : value;
    drag.current = {
      point: coordinate(event),
      size: startValue,
      latest: startValue,
      container,
      paint: holdPictures(
        event.currentTarget.closest('[data-slot="pane-split"]'),
        axis,
        growth,
        (size) => onResize(size, container, false) - value,
      ),
    };
  };

  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (!drag.current) return;
    const next = drag.current.size + growth * (coordinate(event) - drag.current.point);
    drag.current.latest = next;
    drag.current.paint(next);
  };

  const finishPointer = (event: PointerEvent<HTMLDivElement>) => {
    if (!drag.current) return;
    const { latest, container, paint } = drag.current;
    paint();
    drag.current = null;
    delete event.currentTarget.dataset.dragging;
    if (event.currentTarget.hasPointerCapture(event.pointerId))
      event.currentTarget.releasePointerCapture(event.pointerId);
    onResize(latest, container, true);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const negative = axis === "horizontal" ? event.key === "ArrowLeft" : event.key === "ArrowUp";
    const positive = axis === "horizontal" ? event.key === "ArrowRight" : event.key === "ArrowDown";
    if (!negative && !positive && event.key !== "Home") return;
    event.preventDefault();
    if (event.key === "Home") return state.reset();
    const direction = positive ? 1 : -1;
    onResize(value + growth * direction * 16, containerSize(), true);
  };

  const horizontal = axis === "horizontal";
  const mark =
    reveal === "interaction"
      ? "invisible group-hover/resize:visible group-focus-visible/resize:visible group-data-[dragging]/resize:visible"
      : "";
  return (
    <TooltipHint content="Drag or use arrow keys to resize · Home or double-click resets">
      <div
        data-slot="pane-resize"
        data-axis={axis}
        role="separator"
        tabIndex={0}
        aria-orientation={horizontal ? "vertical" : "horizontal"}
        aria-valuemin={spec.minSize}
        aria-valuemax={spec.maxSize}
        aria-valuenow={Math.round(value)}
        data-surface={reveal === "interaction" ? undefined : "page"}
        aria-label="Resize pane"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={finishPointer}
        onPointerCancel={finishPointer}
        onLostPointerCapture={finishPointer}
        onKeyDown={onKeyDown}
        onDoubleClick={state.reset}
        className={`group/resize relative z-raised flex size-full min-h-0 min-w-0 touch-none items-center justify-center ${horizontal ? "cursor-col-resize" : "cursor-row-resize"}`}
      >
        <span
          className={`bg-line transition-colors duration-control group-hover/resize:bg-ink-2 group-active/resize:bg-ink motion-reduce:transition-none ${horizontal ? "h-full w-px" : "h-px w-full"} ${mark}`}
        />
        <span
          data-slot="pane-resize-grip"
          data-corner="center"
          className={`absolute bg-line-2 ${horizontal ? "h-(--control-h) w-px" : "h-px w-(--control-h)"} ${mark}`}
          style={{ top: "50%", left: "50%", translate: "-50% -50%" }}
        />
      </div>
    </TooltipHint>
  );
}

interface PaneSplitProps {
  id?: string;
  axis: "horizontal" | "vertical";
  start: ReactNode;
  end: ReactNode;
  /** `target` is the side the seam sizes; it is layout, never a fold: folding is `collapse`. */
  resize?: PaneSizeSpec & { target: PaneSide };
  grow?: boolean;
  solved?: PaneSolved;
  /** Keep the gutter interactive at rest and reveal its marks on hover, keyboard focus or drag. */
  resizeReveal?: PaneResizeHandleProps["reveal"];
  /** The frame's ground for this split; given, no side recedes to the support plane. */
  ground?: Ground;
}

const NO_RESIZE: PaneSizeSpec & { target: PaneSide } = {
  defaultSize: 0,
  minSize: 0,
  target: "start",
};

// Width requirements cross component/graph boundaries, including splits inside vertical panes.
type PaneWidths = { open: number; compact: number };
const PaneMinimum = createContext<((id: symbol, width: PaneWidths) => () => void) | null>(null);
/** The floors of what is inside stop here: the enclosing seam sizes this side by its own declared
 * floor, and the content yields internally (folds a rail) when given less. The dock's Pea side is
 * the case: a chat's reading measure must not hold a helper pane at 891px. */
export function PaneFloorBoundary({ children }: { children: ReactNode }) {
  return <PaneMinimum value={null}>{children}</PaneMinimum>;
}
function useChildMinimum() {
  const widths = useRef(new Map<symbol, PaneWidths>());
  const [minimum, setMinimum] = useState<PaneWidths>({ open: 0, compact: 0 });
  const register = useCallback((id: symbol, width: PaneWidths) => {
    const update = () =>
      setMinimum({
        open: Math.max(0, ...[...widths.current.values()].map((width) => width.open)),
        compact: Math.max(0, ...[...widths.current.values()].map((width) => width.compact)),
      });
    widths.current.set(id, width);
    update();
    return () => {
      widths.current.delete(id);
      update();
    };
  }, []);
  return [minimum, register] as const;
}

export const paneSplitRecipe = tv({
  base: "grid size-full min-h-0 min-w-0 overflow-visible",
  variants: {
    grow: { true: "min-h-0 flex-1" },
  },
});

/** Binary compositional escape hatch. Null sides retain their wrappers but consume no track. */
export function PaneSplit({
  id,
  axis,
  start,
  end,
  resize,
  grow,
  solved,
  ground,
  resizeReveal,
}: PaneSplitProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const parentMinimum = useContext(PaneMinimum);
  const minimumId = useRef(Symbol());
  const [startMinimum, registerStart] = useChildMinimum();
  const [endMinimum, registerEnd] = useChildMinimum();
  const [gutter, setGutter] = useState(0);
  const [railSize, setRailSize] = useState(32);
  const [availableWidth, setAvailableWidth] = useState(0);
  const spec = resize ?? NO_RESIZE;
  const own = spec.target === "start" ? startMinimum : endMinimum;
  const other = spec.target === "start" ? endMinimum : startMinimum;
  const ownOpen = Math.max(spec.minSize, own.open, solved?.floor ?? 0);
  // An explicit opposite floor lets that branch yield internally before this seam folds it.
  const otherOpen = spec.minOtherSize ?? Math.max(spec.minSize, other.open);
  const ownCompact = Math.max(spec.minSize, own.compact);
  const otherCompact = spec.minOtherSize ?? Math.max(spec.minSize, other.compact);
  const openFits = availableWidth === 0 || availableWidth >= ownOpen + otherOpen + gutter;
  const ownMinimum = openFits ? ownOpen : ownCompact;
  const otherMinimum = openFits ? otherOpen : otherCompact;
  const effectiveResize =
    axis === "horizontal" ? { ...spec, minSize: ownMinimum, minOtherSize: otherMinimum } : spec;
  const state = usePaneSize(effectiveResize);
  const [ownStacked, setStacked] = useState(false);
  const [ownAutoFold, setAutoFold] = useState<PaneSide | null>(null);
  // A solved split draws the frame's decision; its own fit below stays for unsolved specimens.
  const stacked = solved ? solved.mode === "stack" : ownStacked;
  const autoFold = solved ? null : ownAutoFold;
  const horizontal = axis === "horizontal" && !stacked;
  const bothSides = start != null && end != null;
  const minimumWidth = !bothSides
    ? start != null
      ? startMinimum.compact
      : endMinimum.compact
    : axis === "horizontal"
      ? ownMinimum + otherMinimum + gutter
      : Math.max(startMinimum.compact, endMinimum.compact);
  // Ancestors reserve the surviving subject, letting descendants yield before a whole branch.
  const rails = resize?.collapse;
  const fallback = rails?.[spec.target] ? spec.target : rails?.[state.other] ? state.other : null;
  const survivorMinimum = fallback === spec.target ? otherCompact : ownCompact;
  const compactWidth =
    !bothSides || axis !== "horizontal"
      ? minimumWidth
      : fallback
        ? survivorMinimum + gutter + railSize
        : Math.max(ownCompact, otherCompact);
  const openWidth = !bothSides
    ? start != null
      ? startMinimum.open
      : endMinimum.open
    : axis === "horizontal"
      ? ownOpen + otherOpen + gutter
      : Math.max(startMinimum.open, endMinimum.open);
  const minimumLease = useRef<{ parent: typeof parentMinimum; release: () => void } | null>(null);
  useLayoutEffect(() => {
    if (minimumLease.current?.parent !== parentMinimum) minimumLease.current?.release();
    minimumLease.current = parentMinimum
      ? {
          parent: parentMinimum,
          release: parentMinimum(minimumId.current, { open: openWidth, compact: compactWidth }),
        }
      : null;
  }, [parentMinimum, openWidth, compactWidth]);
  // Suspense and Activity disconnect layout effects without removing the region. Its minimum
  // remains reserved until actual removal; otherwise a loading neighbor unfolds, then folds again.
  useInsertionEffect(
    () => () => {
      const release = minimumLease.current?.release;
      queueMicrotask(() => release?.());
    },
    [],
  );
  const target = resize?.target ?? "start";
  const folded =
    bothSides && !stacked ? (solved ? solved.folded : (state.collapsed ?? autoFold)) : null;
  const expand = (side: PaneSide) => {
    state.expand(side);
    if (autoFold != null && !(resize?.collapse?.start && resize.collapse.end)) {
      setAutoFold(null);
      setStacked(true);
    }
  };
  const railSpec = folded && resize?.collapse?.[folded];
  const hidden = railSpec ? folded : null;
  const sized = folded == null ? "var(--pane-size)" : folded === target ? LIP : "minmax(0, 1fr)";
  const rest = folded != null && folded !== target ? LIP : "minmax(0, 1fr)";
  const tracks = !bothSides
    ? "minmax(0, 1fr)"
    : stacked
      ? "minmax(0, 1fr) var(--gutter) minmax(0, 1fr)"
      : resize == null
        ? `minmax(${horizontal ? startMinimum.compact : 0}px, 1fr) var(--gutter) minmax(${horizontal ? endMinimum.compact : 0}px, 1fr)`
        : target === "start"
          ? `${sized} var(--gutter) ${rest}`
          : `${rest} var(--gutter) ${sized}`;
  const gridStyle = {
    "--pane-size": `${solved?.size ?? state.renderedSize}px`,
    [horizontal ? "gridTemplateColumns" : "gridTemplateRows"]: tracks,
  } as CSSProperties;

  const seamSize = () =>
    rootRef.current
      ? parseFloat(getComputedStyle(rootRef.current).getPropertyValue("--gutter")) || 0
      : 0;
  const measuredContainer = () => {
    const rect = rootRef.current?.getBoundingClientRect();
    return rect ? (horizontal ? rect.width : rect.height) - seamSize() : undefined;
  };

  usePaneFit(
    rootRef,
    (rect) => {
      // Retained/occluded panes have no layout; keep their last committed geometry.
      if (solved || rect.width <= 0 || rect.height <= 0) return;
      const gutter = seamSize();
      setGutter(gutter);
      setAvailableWidth(rect.width);
      setRailSize(
        rootRef.current
          ? parseFloat(getComputedStyle(rootRef.current).getPropertyValue("--control-h")) || 24
          : 24,
      );
      const constrained =
        bothSides && axis === "horizontal" && rect.width > 0 && rect.width < minimumWidth;
      // Focus/expansion chooses the survivor; splits without rails can still stack.
      const rails = resize?.collapse;
      const preferred = state.preferredFold();
      const yields = rails?.[preferred]
        ? preferred
        : rails?.[target]
          ? target
          : rails?.[state.other]
            ? state.other
            : null;
      const stack = constrained && yields == null;
      setStacked(stack);
      setAutoFold(constrained ? yields : null);
      if (!stack) state.fit((axis === "horizontal" ? rect.width : rect.height) - gutter);
    },
    minimumWidth,
  );

  // A rail's slots run the way its title does: down a side-by-side seam's lip, across a stacked one's.
  const railTitle = horizontal ? "vertical" : "horizontal";
  const renderSide = (side: PaneSide, child: ReactNode) => {
    const rail = hidden === side;
    const style = horizontal
      ? { gridColumn: bothSides ? (side === "start" ? 1 : 3) : 1, gridRow: 1 }
      : { gridColumn: 1, gridRow: bothSides ? (side === "start" ? 1 : 3) : 1 };
    return (
      <>
        {rail && railSpec && (
          <div
            data-slot="pane-lip"
            data-axis={horizontal ? "horizontal" : "vertical"}
            style={style}
          >
            <PaneSlot at="head" items={railSpec.slots?.head} rail={railTitle} />
            <Lip
              {...railSpec}
              split={id}
              side={side}
              axis={horizontal ? "horizontal" : "vertical"}
              expand={() => expand(side)}
            />
            <PaneSlot at="foot" items={railSpec.slots?.foot} rail={railTitle} />
          </div>
        )}
        <div
          data-pane-side={side}
          // A side that folds to a lip unfolds out of it.
          {...(resize?.collapse?.[side] &&
            piece(`pane:${id}-${side}`, { travel: "reveal", home: `lip:${id}-${side}` }))}
          data-surface={
            bothSides &&
            !ground &&
            (resize
              ? side === resize.target
              : !(isValidElement<{ grow?: boolean }>(child) && child.props.grow))
              ? "support"
              : undefined
          }
          className={
            child == null || rail ? "hidden" : "flex min-h-0 min-w-0 flex-col overflow-visible"
          }
          style={style}
          onFocusCapture={(event) => reaches(event) && state.focus(side)}
          onPointerDownCapture={(event) => reaches(event) && state.focus(side)}
        >
          {/* Responsive rails keep intrinsic measurements mounted so ancestors cannot oscillate.
              Explicit folds release effects and retain edits until the person expands them. */}
          <PaneMinimum value={side === "start" ? registerStart : registerEnd}>
            <Activity mode={rail && resize?.collapse?.collapsed === side ? "hidden" : "visible"}>
              {child}
            </Activity>
          </PaneMinimum>
        </div>
      </>
    );
  };

  return (
    <div
      ref={rootRef}
      data-slot="pane-split"
      data-layout-split={id}
      data-pane-folded={folded ?? undefined}
      data-pane-stacked={stacked || undefined}
      data-pane-min-size={effectiveResize.minSize}
      data-pane-min-other-size={effectiveResize.minOtherSize ?? effectiveResize.minSize}
      data-pane-target={target}
      data-axis={horizontal ? "horizontal" : "vertical"}
      data-surface={ground ?? "page"}
      className={paneSplitRecipe({ grow })}
      style={gridStyle}
    >
      {renderSide("start", start)}
      {bothSides && resize && !stacked && (
        <div
          className="relative size-full min-h-0 min-w-0"
          style={horizontal ? { gridColumn: 2, gridRow: 1 } : { gridColumn: 1, gridRow: 2 }}
        >
          <PaneResizeHandle
            axis={horizontal ? "horizontal" : "vertical"}
            split={rootRef}
            state={state}
            spec={effectiveResize}
            containerSize={measuredContainer}
            reveal={resizeReveal}
          />
          {/* The seam puts either side aside: a quiet glyph each side of its grip, always drawn so
              a first press finds it, and after the grip in the tab order. */}
          {horizontal &&
            folded == null &&
            (["start", "end"] as const).map((side) => {
              const rail = resize.collapse?.[side];
              return (
                rail && (
                  <Button
                    key={side}
                    kind="quiet"
                    label={`Fold ${rail.title}`}
                    icon={CHEVRON.horizontal[side]}
                    aria-expanded
                    data-slot="pane-aside"
                    data-side={side}
                    onClick={(event) => {
                      // A keyboard fold hands focus to the lip's expand press it made, found by
                      // what it is, never by position: the rail's head slot comes before it.
                      const focused = event.currentTarget === document.activeElement;
                      void move("unfold", () => state.fold(side));
                      if (focused)
                        rootRef.current
                          ?.querySelector<HTMLElement>(
                            ':scope > [data-slot="pane-lip"] [data-slot="pane-rail"]',
                          )
                          ?.focus();
                    }}
                    {...(id && piece(`aside:${id}-${side}`))}
                  />
                )
              );
            })}
        </div>
      )}
      {renderSide("end", end)}
    </div>
  );
}
