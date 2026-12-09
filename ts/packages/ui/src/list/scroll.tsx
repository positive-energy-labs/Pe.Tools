/** The scroll owner and the virtual body (SPEC rows 19–24; COHESION 1: no strip, native bars are ground's). */
import { useVirtualizer } from "@tanstack/react-virtual";
import { createContext, use, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { OverlayContext } from "../overlay/popover.tsx";
import type { Collection } from "./collection.ts";

/** The scroller and the popover it sits in: a popover body owns its own scroller (row 19, DS1). */
const Owner = createContext<{ el: HTMLElement | null; at?: string } | undefined>(undefined);

export function Scroll({ children, className = "" }: { children: ReactNode; className?: string }) {
  const [[el, setEl], at] = [useState<HTMLElement | null>(null), use(OverlayContext)?.name];
  return (
    <div
      ref={setEl}
      data-scroll
      className={`relative overflow-auto @container/scroll ${at ? "[scrollbar-gutter:stable]" : ""} ${className}`}
    >
      <Owner value={{ el, at }}>{children}</Owner>
    </div>
  );
}

/** `undefined`: no `Scroll` above in this popover (a subject is not a boundary), so a face mounts one. */
export const useOwner = (o = use(Owner), c = use(OverlayContext)) =>
  !c || c.subject || o?.at === c.name ? o : undefined;

/** Virtualize `of.view` against the nearest `Scroll`; `chrome` counts sticky rows above the body. */
export function useBody<T>(of: Collection<T>, chrome: number) {
  const el = use(Owner)?.el;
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
      const out = new Set(keep);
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
  /** A row's offset, or the block a sticky head rides in: its own block. */
  const place = (i: number, start: number) => {
    const e = view[i]!;
    if (e.kind !== "head") return { transform: `translateY(${start - margin}px)` };
    let end = i + 1;
    while (view[end] && view[end]!.depth > e.depth) end++;
    return {
      transform: `translateY(${start - margin}px)`,
      height: (v.measurementsCache[end]?.start ?? v.getTotalSize() + margin) - start,
    };
  };
  const page = () => (v.range ? v.range.endIndex - v.range.startIndex : 10);
  return { v, body, place, page };
}
