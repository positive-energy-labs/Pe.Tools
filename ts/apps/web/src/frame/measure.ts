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

type Overlay = {
  visible: boolean;
  getTitlebarAreaRect(): DOMRect;
  addEventListener(event: "geometrychange", listener: () => void): void;
  removeEventListener(event: "geometrychange", listener: () => void): void;
};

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

export const FrameCompact = createContext(false);

const FloorReport = createContext<((id: symbol, width: number) => void) | null>(null);

export function useReportFloor(width: number) {
  const report = useContext(FloorReport);
  const [id] = useState(() => Symbol());
  useLayoutEffect(() => report?.(id, Math.ceil(width)), [report, id, width]);
  useInsertionEffect(() => () => queueMicrotask(() => report?.(id, 0)), [report, id]);
}

const UNLAID: Extent = { width: 1440, height: 800 };
const px = (style: CSSStyleDeclaration, name: string, fallback: number) =>
  parseFloat(style.getPropertyValue(name)) || fallback;

export function useMeasured(host: RefObject<HTMLElement | null>) {
  const [measured, setMeasured] = useState<Omit<Measured, "caption">>({
    viewport: UNLAID,
    minimums: {},
    rail: 24,
    gutter: 8,
  });
  useLayoutEffect(() => {
    const node = host.current;
    if (!node) return;
    const read = (rect: Pick<DOMRectReadOnly, "width" | "height">) => {
      if (rect.width <= 0 || rect.height <= 0) return;
      const style = getComputedStyle(node);
      const gutter = px(style, "--spacing-gutter", 8);
      const viewport = { width: Math.round(rect.width), height: Math.round(rect.height) };
      const rail = px(style, "--spacing-row", 24);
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
        children.reduce(
          (sum, child) => sum + Math.max(child.scrollWidth, child.getBoundingClientRect().width),
          0,
        ) +
        Math.max(0, children.length - 1) * parseFloat(style.columnGap) +
        parseFloat(style.paddingLeft) +
        parseFloat(style.paddingRight);
      const height = Math.max(...children.map((child) => child.getBoundingClientRect().height));
      setOverflow(width > area.width || height > area.height);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    for (const child of node.children) observer.observe(child);
    return () => observer.disconnect();
  }, [row, area, compact, overflow]);
  return overflow;
}
