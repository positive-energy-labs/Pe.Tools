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

import { ChevronDown, ChevronLeft, ChevronRight, ChevronUp } from "lucide-react";

import { Button } from "./button";
import { tv } from "../../lib/tv";
import { TooltipHint } from "./tooltip";

export type PaneSide = "start" | "end";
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

/** What a folded side becomes: its rail, the title under an expand press. Nothing else. */
export interface PaneRail {
  title: string;
  /** Requested sizes under this fold the side; unset, it is the side's floor (`minSize` for the
   * sized side, `minOtherSize` for the other). Between the two the side holds at its floor. */
  collapseBelow?: number;
  /** The rail stays drawn but its expand press is inert, and says why (nothing to open yet). */
  refusal?: string;
  /** The folded child's id (a pane id or a split id): focus finds the reopened side by it. */
  expands?: string;
}

/** A folded side as a frame draws it. */
export type PaneRailRender = (
  rail: PaneRail & { side: PaneSide; axis: "horizontal" | "vertical"; expand: () => void },
) => ReactNode;
/** How a frame folds every split under it, its routes' included: `track` draws the rail in the
 * folded side's own strip; `corner` takes no strip and hands the rail to the head of the pane
 * still open on that edge (a desk's turned corner). */
export type PaneRailFrame = Readonly<{ render: PaneRailRender; place: "track" | "corner" }>;

const kitRail: PaneRailRender = ({ side, axis, title, refusal, expands, expand }) => (
  <>
    <Button
      label={`Expand ${title}`}
      data-expands={expands}
      icon={
        axis === "horizontal"
          ? side === "start"
            ? ChevronRight
            : ChevronLeft
          : side === "start"
            ? ChevronDown
            : ChevronUp
      }
      refusal={refusal}
      onClick={expand}
    />
    <PaneRailTitle
      title={title}
      orientation={axis === "horizontal" ? "vertical" : "horizontal"}
      refused={refusal != null}
    />
  </>
);

export const PaneRailContext = createContext<PaneRailFrame>({ render: kitRail, place: "track" });
type Corners = Readonly<{ start: readonly ReactNode[]; end: readonly ReactNode[] }>;
export const NO_CORNERS: Corners = { start: [], end: [] };
/** A press or focus on a rail (a strip or a corner in another pane's head) reopens a side; it is
 * not the person reaching the pane the corner sits in, so no split or frame counts it as focus. */
export const reaches = (event: { target: EventTarget | null }) =>
  !(event.target instanceof Element && event.target.closest('[data-slot="pane-rail"]'));
/** Corners owed to the first pane head on each edge. A Pane draws them and gives its body none. */
export const PaneCorners = createContext<Corners>(NO_CORNERS);

/** Folding is the split's, not the consumer's: one state names the folded side, so the shared
 * seam always keeps the other open, and either side folds only to its rail. A side folds when a
 * drag or the container takes it under its floor; the rail's press reopens it. */
export interface PaneCollapseSpec {
  collapsed: PaneSide | null;
  onCollapsedChange: (side: PaneSide | null) => void;
  start?: PaneRail;
  end?: PaneRail;
}

/** A rail is one control plus a gutter (32px comfort), the same box on every split. */
const RAIL = "calc(var(--control-h) + var(--gutter))";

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
  const opposite = (side: PaneSide): PaneSide => (side === "start" ? "end" : "start");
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
}

function PaneResizeHandle({ axis, split, state, spec, containerSize }: PaneResizeHandleProps) {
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

  return (
    <TooltipHint content="Drag or use arrow keys to resize · Home or double-click resets">
      <div
        data-slot="pane-resize"
        data-axis={axis}
        role="separator"
        tabIndex={0}
        aria-orientation={axis === "horizontal" ? "vertical" : "horizontal"}
        aria-valuemin={spec.minSize}
        aria-valuemax={spec.maxSize}
        aria-valuenow={Math.round(value)}
        data-surface="page"
        aria-label="Resize pane"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={finishPointer}
        onPointerCancel={finishPointer}
        onKeyDown={onKeyDown}
        onDoubleClick={state.reset}
        className={`group relative z-raised flex touch-none items-center justify-center ${axis === "horizontal" ? "h-full w-(--gutter) cursor-col-resize" : "h-(--gutter) w-full cursor-row-resize"}`}
      >
        <span
          className={`bg-line transition-colors duration-control group-hover:bg-ink-2 group-active:bg-ink motion-reduce:transition-none ${axis === "horizontal" ? "h-full w-px" : "h-px w-full"}`}
        />
        <span
          data-slot="pane-resize-grip"
          data-corner="center"
          className={`absolute bg-line-2 ${axis === "horizontal" ? "h-(--control-h) w-px" : "h-px w-(--control-h)"}`}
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
export function PaneSplit({ id, axis, start, end, resize, grow, solved, ground }: PaneSplitProps) {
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
  const ownOpen = Math.max(spec.minSize, own.open);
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
  const railFrame = useContext(PaneRailContext);
  const railSpec = folded && resize?.collapse?.[folded];
  const railNode =
    folded && railSpec && (folded === "start" ? start : end) != null
      ? railFrame.render({
          ...railSpec,
          side: folded,
          axis: horizontal ? "horizontal" : "vertical",
          expand: () => expand(folded),
        })
      : undefined;
  // A corner fold takes no strip and no gutter: the open side's head holds the rail.
  const cornered = railNode !== undefined && railFrame.place === "corner";
  const railTrack = cornered ? "0px" : RAIL;
  const seam = cornered ? "0px" : "var(--gutter)";
  // A horizontal split passes each edge's corners to that side; a vertical one, both to its top.
  const inherited = useContext(PaneCorners);
  // A folded side is hidden, so the side still open takes every corner owed to this split.
  const hidden = railNode !== undefined ? folded : null;
  const cornersOf = (side: PaneSide): Corners => {
    if (side === hidden) return NO_CORNERS;
    const own = cornered
      ? [
          <span
            key={`${id}:${folded}`}
            data-slot="pane-rail"
            data-pane-rail-place="corner"
            data-pane-rail-side={folded}
            className="contents"
          >
            {railNode}
          </span>,
        ]
      : [];
    const survivor = !bothSides || hidden !== null;
    const top = side === "start" || survivor;
    const passed = {
      start: top ? inherited.start : NO_CORNERS.start,
      end: (horizontal ? side === "end" || survivor : top) ? inherited.end : NO_CORNERS.end,
    };
    // Unchanged corners keep their identity, so an unfolded split re-renders no Pane.
    if (!own.length)
      return passed.start === inherited.start && passed.end === inherited.end
        ? inherited
        : passed.start === NO_CORNERS.start && passed.end === NO_CORNERS.end
          ? NO_CORNERS
          : passed;
    // The corner sits on the folded side's edge of the open pane.
    return horizontal && folded === "end"
      ? { start: passed.start, end: [...passed.end, ...own] }
      : { start: [...passed.start, ...own], end: passed.end };
  };
  const sized =
    folded == null ? "var(--pane-size)" : folded === target ? railTrack : "minmax(0, 1fr)";
  const rest = folded != null && folded !== target ? railTrack : "minmax(0, 1fr)";
  const tracks = !bothSides
    ? "minmax(0, 1fr)"
    : stacked
      ? "minmax(0, 1fr) var(--gutter) minmax(0, 1fr)"
      : resize == null
        ? `minmax(${horizontal ? startMinimum.compact : 0}px, 1fr) var(--gutter) minmax(${horizontal ? endMinimum.compact : 0}px, 1fr)`
        : target === "start"
          ? `${sized} ${seam} ${rest}`
          : `${rest} ${seam} ${sized}`;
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
        gutter +
          (rootRef.current
            ? parseFloat(getComputedStyle(rootRef.current).getPropertyValue("--control-h")) || 24
            : 24),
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

  const renderSide = (side: PaneSide, child: ReactNode) => {
    const rail = railNode !== undefined && folded === side;
    const strip = rail && !cornered && railNode != null;
    const style = horizontal
      ? { gridColumn: bothSides ? (side === "start" ? 1 : 3) : 1, gridRow: 1 }
      : { gridColumn: 1, gridRow: bothSides ? (side === "start" ? 1 : 3) : 1 };
    return (
      <>
        {strip && (
          <div
            data-slot="pane-rail"
            data-pane-rail-side={side}
            className={
              horizontal
                ? "flex min-h-0 flex-col items-center gap-2 py-2"
                : "flex min-w-0 items-center gap-2 px-2"
            }
            style={style}
          >
            {railNode}
          </div>
        )}
        <div
          data-pane-side={side}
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
            <PaneCorners value={cornersOf(side)}>
              <Activity mode={rail && resize?.collapse?.collapsed === side ? "hidden" : "visible"}>
                {child}
              </Activity>
            </PaneCorners>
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
          className="size-full min-h-0 min-w-0"
          style={horizontal ? { gridColumn: 2, gridRow: 1 } : { gridColumn: 1, gridRow: 2 }}
        >
          <PaneResizeHandle
            axis={horizontal ? "horizontal" : "vertical"}
            split={rootRef}
            state={state}
            spec={effectiveResize}
            containerSize={measuredContainer}
          />
        </div>
      )}
      {renderSide("end", end)}
    </div>
  );
}
