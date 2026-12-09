import { useLayoutEffect, useRef, type ReactNode } from "react";

interface LeaderItem {
  key: string;
  /** Segment midpoints, as fractions of the track. Several segments can share one label. */
  at?: readonly number[];
  label?: ReactNode;
  value?: ReactNode;
  dashed?: boolean;
  size?: number;
}

type Props = {
  label: string;
  items: readonly LeaderItem[];
  track?: ReactNode;
  /** Composed rows identify themselves with `data-key`. */
  children?: ReactNode;
  width?: number;
  bottom?: boolean;
  right?: boolean;
};
/** One ink connects measured segments to their composed labels. */
export function LeaderDiagram(props: Props) {
  const { items, track, children, bottom = false, right = false } = props;
  const root = useRef<HTMLDivElement>(null);
  const bar = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const box = root.current;
    const source = bar.current;
    if (!box || !source) return;
    const measure = () => {
      const origin = box.getBoundingClientRect();
      const track = source.getBoundingClientRect();
      const x = track.left - origin.left;
      const y = (bottom ? track.top : track.bottom) - origin.top;
      const targets = [...box.querySelectorAll<HTMLElement>("[data-key]")];
      const paths = [...box.querySelectorAll<SVGPathElement>("[data-leader-line]")];
      for (const item of items) {
        const target = targets.find((node) => node.dataset.key === item.key);
        const path = paths.find((node) => node.dataset.leaderLine === item.key);
        if (!path) continue;
        if (!target) {
          path.removeAttribute("d");
          continue;
        }
        const rect = target.getBoundingClientRect();
        const end = rect.top + rect.height / 2 - origin.top;
        path.setAttribute(
          "d",
          (item.at ?? [])
            .map(
              (at) =>
                `M${x + Math.max(0, Math.min(1, at)) * track.width} ${y} V${end} H${right ? x : x + track.width}`,
            )
            .join(" "),
        );
      }
    };
    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(box);
    observer?.observe(source);
    box.querySelectorAll<HTMLElement>("[data-key]").forEach((node) => observer?.observe(node));
    box.addEventListener("scroll", measure, true);
    return () => {
      observer?.disconnect();
      box.removeEventListener("scroll", measure, true);
    };
  }, [items, bottom, right, children]);
  // Track and body sit in a two-column grid; the track swaps sides and rows by `right`/`bottom`.
  const [track1, body1] = right ? ["2", "1"] : ["1", "2"];
  const width = `${props.width ?? 120}px`;
  return (
    <div
      ref={root}
      className="relative grid gap-x-2 text-ink-2"
      role="group"
      aria-label={props.label}
      style={{ gridTemplateColumns: right ? `minmax(0,1fr) ${width}` : `${width} minmax(0,1fr)` }}
    >
      <div
        ref={bar}
        className="flex min-h-2 self-start bg-(--line)"
        style={{ gridColumn: track1, gridRow: bottom ? 3 : 1 }}
      >
        {track ??
          items.map((item) => (
            <span
              key={item.key}
              className="block bg-current"
              style={{
                width: `${(item.size ?? 1 / items.length) * 100}%`,
                boxShadow: "inset -1px 0 0 var(--page)",
              }}
            />
          ))}
      </div>
      <div className="min-w-0 text-ink" style={{ gridColumn: body1, gridRow: 2 }}>
        {children ??
          items.map((item) => (
            <div
              key={item.key}
              data-key={item.key}
              className="flex min-h-row items-baseline justify-between gap-2"
            >
              <span>{item.label}</span>
              <span className="font-mono">{item.value}</span>
            </div>
          ))}
      </div>
      <svg
        aria-hidden
        className="pointer-events-none absolute inset-0 size-full overflow-visible fill-none stroke-current"
      >
        {items.map((item) => (
          <path
            key={item.key}
            data-leader-line={item.key}
            strokeDasharray={item.dashed ? "2 2" : undefined}
          />
        ))}
      </svg>
    </div>
  );
}
