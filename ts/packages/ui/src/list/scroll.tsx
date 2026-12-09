/** The scroll owner and the virtual body (SPEC rows 19–24; COHESION 1: no strip, native bars are ground's). */
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  createContext,
  use,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { Collection } from "./collection.ts";

type Owner = { el: HTMLElement; h: number }; // h: `--item-h`, read once
const ScrollCtx = createContext<Owner | null | undefined>(undefined);

export function Scroll({ children, className }: { children: ReactNode; className?: string }) {
  const [owner, setOwner] = useState<Owner | null>(null);
  const ref = useCallback((el: HTMLElement | null) => {
    setOwner(el && { el, h: parseFloat(getComputedStyle(el).getPropertyValue("--item-h")) || 24 });
  }, []);
  return (
    <div ref={ref} data-scroll className={className}>
      <ScrollCtx value={owner}>{children}</ScrollCtx>
    </div>
  );
}

/** `undefined` means no ancestor owns scrolling, so the face mounts its own `Scroll`. */
export const useOwner = () => use(ScrollCtx);

/** Virtualize `of.view` against the nearest `Scroll`; `chrome` counts sticky rows above the body. */
export function useBody<T>(of: Collection<T>, chrome: number) {
  const owner = use(ScrollCtx);
  const h = owner?.h ?? 24;
  const body = useRef<HTMLDivElement | null>(null);
  const [margin, setMargin] = useState(0);
  useLayoutEffect(() => setMargin(body.current?.offsetTop ?? 0), [owner]);
  const { view, index } = of;
  const shape = useMemo(() => {
    const [up, end, stack] = [
      new Int32Array(view.length),
      new Int32Array(view.length).fill(view.length),
      [] as number[],
    ];
    view.forEach((e, i) => {
      while (stack.length && view[stack.at(-1)!]!.depth >= e.depth) end[stack.pop()!] = i;
      up[i] = stack.at(-1) ?? -1;
      if (e.kind === "head") stack.push(i);
    });
    const bottoms = view.flatMap((e, i) =>
      e.kind === "head" && e.node.stick === "bottom" ? [i] : [],
    );
    return { up, end, bottoms, depth: view.reduce((d, e) => Math.max(d, e.depth), 0) };
  }, [view]);
  const keep = [of.cursor, of.landed, ...(of.input.keep ?? [])].flatMap(
    (k) => index.get(k ?? "") ?? [],
  );
  const v = useVirtualizer({
    count: view.length,
    getScrollElement: () => owner?.el ?? null,
    initialOffset: () => owner?.el.scrollTop ?? 0, // attaching writes this back: a remount never jumps
    estimateSize: () => h,
    getItemKey: (i) => view[i]!.node.key,
    useFlushSync: false,
    overscan: 0,
    scrollMargin: margin,
    scrollPaddingStart: (shape.depth + chrome) * h, // the stuck stack never covers the cursor
    measureElement: (el) => (el as HTMLElement).offsetHeight || h, // a zero never replaces a real height (L780)
    rangeExtractor: (r) => {
      const n = 2 * (r.endIndex - r.startIndex + 1); // OVERSCAN_VIEWPORTS = 2 per side (L84)
      const out = new Set(keep);
      for (let i = Math.max(0, r.startIndex - n); i <= Math.min(r.count - 1, r.endIndex + n); i++)
        out.add(i);
      for (let i = r.startIndex; i >= 0; i = shape.up[i]!) if (view[i]?.kind === "head") out.add(i);
      for (const i of shape.bottoms) if (i > r.endIndex) out.add(i);
      return [...out].sort((a, b) => a - b);
    },
  });
  of.bridge.scroll = (i) => v.scrollToIndex(i);
  useLayoutEffect(() => {
    const i = index.get(of.bridge.pending ?? "");
    of.bridge.pending = null;
    if (i != null) v.scrollToIndex(i); // reveal(key) is a named move (N4)
  });
  /** A row's offset, or the block a sticky head rides in: its own block (top) or everything above it (bottom). */
  const place = (i: number, start: number) => {
    const e = view[i]!;
    if (e.kind !== "head") return { transform: `translateY(${start - margin}px)` };
    if (e.node.stick === "bottom") return { top: 0, height: start + h - margin };
    const stop =
      shape.end[i]! < view.length
        ? v.measurementsCache[shape.end[i]!]!.start
        : v.getTotalSize() + margin;
    return { top: start - margin, height: stop - start };
  };
  const page = () => (v.range ? v.range.endIndex - v.range.startIndex : 10);
  return { v, body, place, page };
}
