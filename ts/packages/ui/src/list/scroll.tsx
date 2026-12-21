import { useVirtualizer } from "@tanstack/react-virtual";
import { createContext, use, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { OverlayContext } from "../overlay/popover.tsx";
import type { Collection } from "./collection.ts";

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

export const useOwner = (o = use(Owner), c = use(OverlayContext)) =>
  !c || c.subject || o?.at === c.name ? o : undefined;

export function useBody<T>(of: Collection<T>, chrome: number) {
  const el = use(Owner)?.el;
  const { view, index } = of;
  const body = useRef<HTMLDivElement | null>(null);
  const [{ margin, h }, setFrame] = useState({ margin: 0, h: 24 });
  useLayoutEffect(() => {
    const h = el && parseFloat(getComputedStyle(el).getPropertyValue("--spacing-row"));
    setFrame({ margin: body.current?.offsetTop ?? 0, h: h || 24 });
  }, [el]);
  const keep = [of.cursor, of.landed, ...(of.input.keep ?? [])].flatMap(
    (k) => index.get(k ?? "") ?? [],
  );
  const v = useVirtualizer({
    count: view.length,
    getScrollElement: () => el ?? null,
    initialOffset: () => el?.scrollTop ?? 0,
    estimateSize: () => h,
    getItemKey: (i) => view[i]!.node.key,
    useFlushSync: false,
    overscan: 0,
    scrollMargin: margin,
    scrollPaddingStart: (of.deep + chrome) * h,
    measureElement: (row) => (row as HTMLElement).offsetHeight || h,
    rangeExtractor: (r) => {
      const n = 2 * (r.endIndex - r.startIndex + 1);
      const out = new Set(keep);
      for (let i = Math.max(0, r.startIndex - n); i <= Math.min(r.count - 1, r.endIndex + n); i++)
        out.add(i);
      for (let k: string | undefined = view[r.startIndex]?.node.key; k; k = of.up.get(k))
        out.add(index.get(k)!);
      return [...out].sort((a, b) => a - b);
    },
  });
  useLayoutEffect(() => {
    const i = index.get(of.goal.current ?? "");
    of.goal.current = null;
    if (i != null) v.scrollToIndex(i);
  });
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
