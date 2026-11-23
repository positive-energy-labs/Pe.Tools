import { createContext, useEffect, useLayoutEffect, useState, type RefObject } from "react";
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
export function usableOverlay(visible: boolean, rect: Rect) {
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

/** jsdom and a first render have no layout: the solve reads the declared teaching extent. */
const UNLAID: Extent = { width: 1440, height: 800 };
const px = (style: CSSStyleDeclaration, name: string, fallback: number) =>
  parseFloat(style.getPropertyValue(name)) || fallback;

/** The host's extent and the seam and rail tokens, as the solve's `Measured` less the caption. */
export function useMeasured(host: RefObject<HTMLElement | null>): Omit<Measured, "caption"> {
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
      const next = {
        viewport: { width: Math.round(rect.width), height: Math.round(rect.height) },
        minimums: {},
        rail: gutter + px(style, "--control-h", 24),
        gutter,
      };
      setMeasured((prior) =>
        prior.viewport.width === next.viewport.width &&
        prior.viewport.height === next.viewport.height &&
        prior.rail === next.rail &&
        prior.gutter === next.gutter
          ? prior
          : next,
      );
    };
    read(node.getBoundingClientRect());
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => entry && read(entry.contentRect));
    observer.observe(node);
    return () => observer.disconnect();
  }, [host]);
  return measured;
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
