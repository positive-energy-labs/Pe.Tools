/** The scroll owner and the virtual body (SPEC rows 19–24; COHESION 1: no strip, native bars are ground's). */
import { useVirtualizer } from "@tanstack/react-virtual";
import { createContext, use, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { Collection } from "./collection.ts";

/** `undefined` means no ancestor owns scrolling, so a face mounts its own `Scroll`. */
const Owner = createContext<HTMLElement | null | undefined>(undefined);

export function Scroll({ children, className = "" }: { children: ReactNode; className?: string }) {
  const [el, setEl] = useState<HTMLElement | null>(null);
  return (
    <div
      ref={setEl}
      data-scroll
      className={`relative overflow-auto @container/scroll ${className}`}
    >
      <Owner value={el}>{children}</Owner>
    </div>
  );
}

export const useOwner = () => use(Owner);

/** Virtualize `of.view` against the nearest `Scroll`; `chrome` counts sticky rows above the body. */
export function useBody<T>(of: Collection<T>, chrome: number) {
  const el = use(Owner);
  const { view, index } = of;
  const body = useRef<HTMLDivElement | null>(null);
  const [{ margin, h }, setFrame] = useState({ margin: 0, h: 24 });
  useLayoutEffect(() => {
    const h = el && parseFloat(getComputedStyle(el).getPropertyValue("--spacing-row")); // read once
    setFrame({ margin: body.current?.offsetTop ?? 0, h: h || 24 });
  }, [el]);
  const keep = [of.cursor, of.landed, ...(of.input.keep ?? [])].flatMap(
    (k) => index.get(k ?? "") ?? [],
  );
  const v = useVirtualizer({
    count: view.length,
    getScrollElement: () => el ?? null,
    initialOffset: () => el?.scrollTop ?? 0, // attaching writes this back: a remount never jumps
    estimateSize: () => h,
    getItemKey: (i) => view[i]!.node.key,
    useFlushSync: false,
    overscan: 0,
    scrollMargin: margin,
    scrollPaddingStart: (of.deep + chrome) * h, // the stuck stack never covers the cursor
    measureElement: (row) => (row as HTMLElement).offsetHeight || h, // a zero never replaces a real height (L780)
    rangeExtractor: (r) => {
      const n = 2 * (r.endIndex - r.startIndex + 1); // OVERSCAN_VIEWPORTS = 2 per side (L84)
      const out = new Set(keep.concat(of.bottoms.filter((i) => i > r.endIndex)));
      for (let i = Math.max(0, r.startIndex - n); i <= Math.min(r.count - 1, r.endIndex + n); i++)
        out.add(i);
      // the stuck head chain over the first row
      for (let k: string | undefined = view[r.startIndex]?.node.key; k; k = of.up.get(k))
        out.add(index.get(k)!);
      return [...out].sort((a, b) => a - b);
    },
  });
  useLayoutEffect(() => {
    const i = index.get(of.goal.current ?? "");
    of.goal.current = null;
    if (i != null) v.scrollToIndex(i); // a key move or reveal(key) is a named move (N4)
  });
  /** A row's offset, or the block a sticky head rides in: its own block (top) or everything above it (bottom). */
  const place = (i: number, start: number) => {
    const e = view[i]!;
    if (e.kind !== "head") return { transform: `translateY(${start - margin}px)` };
    if (e.node.stick) return { top: 0, height: start + h - margin };
    let end = i + 1;
    while (view[end] && view[end]!.depth > e.depth) end++;
    return {
      top: start - margin,
      height: (v.measurementsCache[end]?.start ?? v.getTotalSize() + margin) - start,
    };
  };
  const page = () => (v.range ? v.range.endIndex - v.range.startIndex : 10);
  return { v, body, place, page };
}
