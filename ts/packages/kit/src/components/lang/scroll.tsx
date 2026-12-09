import {
  createContext,
  useCallback,
  useContext,
  useId,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";
import { cn } from "../../lib/utils";

const ScrollContext = createContext<HTMLDivElement | null>(null);
const rowHeightCache = new WeakMap<HTMLElement, number>();

export interface ScrollProps extends ComponentProps<"div"> {
  children: ReactNode;
  maxHeight?: string;
  axis?: "y" | "both";
  fieldClassName?: string;
}

/** Single native scroll container in @pe/kit, sharing its scroller with virtualized lists. */
export function Scroll({
  children,
  maxHeight,
  axis = "y",
  fieldClassName,
  className,
  style,
  id,
  ref,
  ...rest
}: ScrollProps) {
  const fallbackId = useId();
  const [element, setElement] = useState<HTMLDivElement | null>(null);
  const attach = useCallback(
    (node: HTMLDivElement | null) => {
      setElement(node);
      if (typeof ref === "function") ref(node);
      else if (ref) ref.current = node;
    },
    [ref],
  );
  return (
    <div
      {...rest}
      ref={attach}
      id={id ?? fallbackId}
      data-scroll=""
      data-axis={axis}
      style={maxHeight != null ? { ...style, maxHeight } : style}
      className={cn(
        axis === "both" ? "flex flex-col overflow-auto" : "overflow-x-hidden overflow-y-auto",
        "overscroll-contain [scrollbar-gutter:stable]",
        className,
      )}
    >
      <div
        data-scroll-field=""
        className={cn("flex min-w-0 shrink-0 grow flex-col", fieldClassName)}
      >
        <ScrollContext value={element}>{children}</ScrollContext>
      </div>
    </div>
  );
}

export function useScroller(): HTMLElement | null {
  return useContext(ScrollContext);
}

/** Reads computed `--item-h` once per scroller element (fallback 20px). */
export function useRowHeight(): number {
  const scroller = useContext(ScrollContext);
  if (!scroller) return 20;
  const cached = rowHeightCache.get(scroller);
  if (cached !== undefined) return cached;
  const parsed = parseFloat(getComputedStyle(scroller).getPropertyValue("--item-h"));
  const value = Number.isFinite(parsed) && parsed > 0 ? parsed : 20;
  rowHeightCache.set(scroller, value);
  return value;
}

/** Ensures no intermediate scrollable ancestor sits between `el` and its owning `Scroll`. */
export function assertScrollOwner(el: HTMLElement, owner: HTMLElement | null, what: string): void {
  for (let cur = el.parentElement; cur && cur !== owner; cur = cur.parentElement) {
    const oy = getComputedStyle(cur).overflowY;
    if (oy === "auto" || oy === "scroll") {
      const tag = cur.tagName.toLowerCase();
      const slot = cur.getAttribute("data-slot");
      const name = slot ? `${tag}[data-slot="${slot}"]` : cur.id ? `${tag}#${cur.id}` : tag;
      throw new Error(
        `${what} has an intermediate scroll container (${name}) before its owning Scroll.`,
      );
    }
  }
}
