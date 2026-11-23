import {
  createContext,
  createElement,
  useCallback,
  useContext,
  useEffect,
  useInsertionEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import type { Extent, FrameSolution, Measured, Rect } from "./solve";

/** The frame's one geometry adapter: the Window Controls Overlay, ResizeObserver rects and the
 * computed seam and rail tokens are read here and nowhere else in the frame. */

type Overlay = {
  visible: boolean;
  getTitlebarAreaRect(): DOMRect;
  addEventListener(event: "geometrychange", listener: () => void): void;
  removeEventListener(event: "geometrychange", listener: () => void): void;
};

/** Caption drawing alone is insufficient: the page must receive usable geometry. */
function usableOverlay(visible: boolean, rect: Rect) {
  return (
    visible &&
    [rect.x, rect.y, rect.width, rect.height].every(Number.isFinite) &&
    rect.x >= 0 &&
    rect.y >= 0 &&
    rect.width > 0 &&
    rect.height > 0
  );
}

/** The WCO titlebar area, the strip free for content, or null in a plain tab. */
export function useTitlebarArea(): Rect | null {
  const [area, setArea] = useState<Rect | null>(null);
  useEffect(() => {
    const controls = (navigator as Navigator & { windowControlsOverlay?: Overlay })
      .windowControlsOverlay;
    const sync = () => {
      const rect = controls?.getTitlebarAreaRect();
      setArea(
        controls && rect && usableOverlay(controls.visible, rect)
          ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height }
          : null,
      );
    };
    sync();
    controls?.addEventListener("geometrychange", sync);
    return () => controls?.removeEventListener("geometrychange", sync);
  }, []);
  return area;
}

/** The solved `compact`, for the bar: its band moves to the drawer below `COMPACT_WIDTH`. */
export const FrameCompact = createContext(false);
/** Who says which document this window works on: the band's picker, or the frame (the desk's
 * name plate). A frame that says it provides "frame", and the band draws no picker. */
export const FrameDocument = createContext<"band" | "frame">("band");

/** Content's hard floor, reported to the frame leaf it renders in. The frame folds that leaf
 * rather than draw it narrower. A nested frame reports its own `hardFloor` the same way. */
const FloorReport = createContext<((id: symbol, width: number) => void) | null>(null);

export function useReportFloor(width: number) {
  const report = useContext(FloorReport);
  const [id] = useState(() => Symbol());
  useLayoutEffect(() => report?.(id, Math.ceil(width)), [report, id, width]);
  // A folded leaf hides its body in an Activity, which disconnects layout effects. Releasing then
  // would reopen the leaf and fold it again forever, so the floor holds until real removal.
  useInsertionEffect(() => () => queueMicrotask(() => report?.(id, 0)), [report, id]);
}

/** jsdom and a first render have no layout: the solve reads the declared teaching extent. */
const UNLAID: Extent = { width: 1440, height: 800 };
const px = (style: CSSStyleDeclaration, name: string, fallback: number) =>
  parseFloat(style.getPropertyValue(name)) || fallback;

/** The host's extent and the seam and rail tokens, as the solve's `Measured` less the caption. */
export function useMeasured(host: RefObject<HTMLElement | null>) {
  const [measured, setMeasured] = useState<Omit<Measured, "caption">>({
    viewport: UNLAID,
    minimums: {},
    rail: 32,
    gutter: 8,
  });
  useLayoutEffect(() => {
    const node = host.current;
    if (!node) return;
    const read = (rect: Pick<DOMRectReadOnly, "width" | "height">) => {
      // A retained or occluded host has no layout; keep its last committed geometry.
      if (rect.width <= 0 || rect.height <= 0) return;
      const style = getComputedStyle(node);
      const gutter = px(style, "--gutter", 8);
      const viewport = { width: Math.round(rect.width), height: Math.round(rect.height) };
      const rail = gutter + px(style, "--control-h", 24);
      setMeasured((prior) =>
        prior.viewport.width === viewport.width &&
        prior.viewport.height === viewport.height &&
        prior.rail === rail &&
        prior.gutter === gutter
          ? prior
          : { ...prior, viewport, rail, gutter },
      );
    };
    read(node.getBoundingClientRect());
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => entry && read(entry.contentRect));
    observer.observe(node);
    return () => observer.disconnect();
  }, [host]);
  // Floors reported per leaf, by reporter; a leaf's floor is its widest report.
  const reports = useRef(new Map<string, Map<symbol, number>>());
  const reporters = useRef(new Map<string, (id: symbol, width: number) => void>());
  const leaf = useCallback((id: string, node: ReactNode) => {
    let report = reporters.current.get(id);
    if (!report) {
      report = (reporter, width) => {
        const own = reports.current.get(id) ?? new Map<symbol, number>();
        if (width > 0) own.set(reporter, width);
        else own.delete(reporter);
        reports.current.set(id, own);
        const floor = Math.max(0, ...own.values());
        setMeasured((prior) =>
          (prior.minimums[id]?.width ?? 0) === floor
            ? prior
            : { ...prior, minimums: { ...prior.minimums, [id]: { width: floor } } },
        );
      };
      reporters.current.set(id, report);
    }
    return createElement(FloorReport, { value: report }, node);
  }, []);
  return useMemo(() => ({ measured, leaf }), [measured, leaf]);
}

/** The band's caption clearance, as solved, for `frame.css`. Removed in a plain tab. */
export function useCaptionVariables(
  caption: FrameSolution["caption"],
  viewport: Extent,
  overlay: boolean,
) {
  const width = Math.max(0, viewport.width - caption.left - caption.right);
  useLayoutEffect(() => {
    const style = document.documentElement.style;
    const values = {
      "--frame-caption-x": caption.left,
      "--frame-caption-width": width,
      "--frame-caption-height": caption.height,
    };
    for (const [name, value] of Object.entries(values))
      if (overlay) style.setProperty(name, `${value}px`);
      else style.removeProperty(name);
  }, [caption.left, width, caption.height, overlay]);
}

/** Whether the bar's row overflows the caption strip; the bar then draws it below the caption.
 * PURGE-20: the caption's one geometry owner is this adapter, so the bar never measures it. */
export function useCaptionOverflow(
  row: RefObject<HTMLElement | null>,
  area: Rect | null,
  compact: boolean,
) {
  const [overflow, setOverflow] = useState(false);
  useEffect(() => {
    const node = row.current;
    if (!node || !area) {
      setOverflow(false);
      return;
    }
    const measure = () => {
      const style = getComputedStyle(node);
      const children = [...node.children];
      const width =
        children.reduce((sum, child) => sum + child.getBoundingClientRect().width, 0) +
        Math.max(0, children.length - 1) * parseFloat(style.columnGap) +
        parseFloat(style.paddingLeft) +
        parseFloat(style.paddingRight);
      const height = Math.max(...children.map((child) => child.getBoundingClientRect().height));
      setOverflow(width > area.width || height > area.height);
    };
    measure();
    const observer = new ResizeObserver(measure);
    for (const child of node.children) observer.observe(child);
    return () => observer.disconnect();
    // The row moves between the caption and the bar's foot on `overflow`: measure it again there.
  }, [row, area, compact, overflow]);
  return overflow;
}
