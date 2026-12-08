import {
  createContext,
  useContext,
  useId,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";

import { cn } from "../../lib/utils";
import "./lang.css";

interface Registry {
  element: HTMLElement;
  /** `--item-h` of this scroller, read once: a virtual list's estimate before rows measure. */
  rowHeight(): number;
}
const ScrollContext = createContext<Registry | null>(null);

/** The element that scrolls this subtree, or null outside a `Scroll`. */
export const useScroller = (): HTMLElement | null => useContext(ScrollContext)?.element ?? null;

/** The enclosing `Scroll`'s row height, for virtual estimates; 20 outside a `Scroll`. */
export const useRowHeight = (): number => useContext(ScrollContext)?.rowHeight() ?? 20;

/**
 * Development: a list scrolls in its own `Scroll`. An overflow box between them (a pane under
 * `scroll="clip"`, a route's own overflow div) would own the scroll the virtualizer tracks.
 */
export function assertScrollOwner(el: HTMLElement, owner: HTMLElement | null, what: string) {
  for (let p = el.parentElement; p && p !== owner; p = p.parentElement) {
    const overflow = getComputedStyle(p).overflowY;
    if (overflow === "auto" || overflow === "scroll")
      throw new Error(
        `${what} scrolls in <${p.tagName.toLowerCase()} class="${p.className}"> instead of its Scroll; render it inside <Scroll> (a Pane body) or give it maxHeight`,
      );
  }
}

export interface ScrollProps extends ComponentProps<"div"> {
  children: ReactNode;
  maxHeight?: string;
  /** `both`: horizontal scrolling too (wide tables). */
  axis?: "y" | "both";
  /** Class on the inner content wrapper, when children need a layout other than a column. */
  fieldClassName?: string;
}

/** The one scroll container with a native scrollbar and shared scroller context for virtual lists. */
export function Scroll({
  children,
  className,
  style,
  maxHeight,
  axis = "y",
  fieldClassName,
  ref,
  ...rest
}: ScrollProps) {
  const id = useId();
  const [element, setElement] = useState<HTMLDivElement | null>(null);
  const measuredHeight = useRef<number | null>(null);
  const registry = useMemo<Registry | null>(
    () =>
      element
        ? {
            element,
            rowHeight() {
              if (measuredHeight.current === null) {
                const raw = getComputedStyle(element).getPropertyValue("--item-h");
                measuredHeight.current = Number.parseFloat(raw) || 20;
              }
              return measuredHeight.current;
            },
          }
        : null,
    [element],
  );
  return (
    <div
      {...rest}
      ref={(node) => {
        setElement(node);
        measuredHeight.current = null;
        if (typeof ref === "function") ref(node);
        else if (ref) ref.current = node;
      }}
      id={rest.id ?? id}
      data-scroll=""
      data-axis={axis}
      className={cn("relative min-h-0 min-w-0", className)}
      style={maxHeight ? { ...style, maxHeight } : style}
    >
      <div
        data-scroll-field=""
        className={cn("flex min-w-0 shrink-0 grow flex-col", fieldClassName)}
      >
        <ScrollContext value={registry}>{children}</ScrollContext>
      </div>
    </div>
  );
}
