import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { KeyScope, ScopeKeys, type Chord } from "../../keys";
import { focusQuiet } from "../../lib/utils";
import { ButtonKind } from "./button";
import { Popover, PopoverContent, PopoverTrigger } from "./popover";
import { useTeach } from "./use-teach";

export const PANE_OBSTACLES =
  "[data-slot='pane-legend'], [data-picture-readout], [data-slot='pane-work'], [data-slot='pane-resize'], [data-slot='pane-resize-grip']";

export interface FloaterSpec {
  key: string;
  kind: "picture" | "legend";
  label: string;
  chord?: Chord;
  says?: string;
  place: "tl" | "tr" | "bl" | "br";
  size?: { width: number; height: number };
  open: boolean;
  onOpenChange(open: boolean): void;
  render(): ReactNode;
}

type Corner = FloaterSpec["place"];
type Size = { width: number; height: number };
const MOVED = "pe:floater-moved";
const CORNER_POS: Record<Corner, string> = {
  tl: "top-(--gutter) left-(--gutter)",
  tr: "top-(--gutter) right-(--gutter)",
  bl: "bottom-(--gutter) left-(--gutter)",
  br: "bottom-(--gutter) right-(--gutter)",
};
const RESIZE_POS: Record<Corner, string> = {
  tl: "bottom-0 right-0 cursor-nwse-resize",
  tr: "bottom-0 left-0 cursor-nesw-resize",
  bl: "top-0 right-0 cursor-nesw-resize",
  br: "top-0 left-0 cursor-nwse-resize",
};

const sizeKey = (el: HTMLElement, key: string) =>
  `pe:floater:${new URL(document.URL).pathname}:${el.closest<HTMLElement>("[data-slot='pane']")?.dataset.teachId ?? "pane"}:${key}`;
const gutterOf = (field: Element) =>
  parseFloat(getComputedStyle(field).getPropertyValue("--gutter")) || 8;

const overlaps = (a: DOMRect, b: DOMRect) =>
  a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;

function clearShift(
  el: HTMLElement,
  field: HTMLElement,
  userSlide: number,
  currentDy: number,
): number {
  const gutter = gutterOf(field);
  const fRect = field.getBoundingClientRect();
  const cRect = el.getBoundingClientRect();
  const base = new DOMRect(cRect.left, cRect.top - currentDy, cRect.width, cRect.height);
  if (!base.width || !base.height) return 0;

  const scope = field.closest<HTMLElement>("[data-slot='pane-split']") ?? field;
  const obstacles: DOMRect[] = [];
  for (const n of scope.querySelectorAll<HTMLElement>(PANE_OBSTACLES)) {
    if (n.closest("[data-slot='floater']")) continue;
    const r = n.getBoundingClientRect();
    if (r.width && r.height) obstacles.push(r);
  }
  for (const s of field.querySelectorAll<HTMLElement>(":scope > [data-slot='floater']")) {
    if (s === el) break;
    const r = s.getBoundingClientRect();
    if (r.width && r.height) obstacles.push(r);
  }

  const tries = [userSlide, 0];
  for (const o of obstacles) {
    if (base.left < o.right && base.right > o.left)
      tries.push(o.top - gutter - base.bottom, o.bottom + gutter - base.top);
  }
  for (const dy of tries) {
    const shifted = new DOMRect(base.left, base.top + dy, base.width, base.height);
    if (
      shifted.top >= fRect.top + gutter - 0.5 &&
      shifted.bottom <= fRect.bottom - gutter + 0.5 &&
      !obstacles.some((o) => overlaps(shifted, o))
    ) {
      return Math.round(dy);
    }
  }
  return 0;
}

export function Floater({
  spec,
}: {
  spec: Omit<FloaterSpec, "onOpenChange"> & Partial<Pick<FloaterSpec, "onOpenChange">>;
}) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [field, setField] = useState<HTMLElement | null>(null);
  const [folded, setFolded] = useState(false);
  const [dy, setDy] = useState(0);
  const dyRef = useRef(0);
  const userSlide = useRef(0);
  const [size, setSize] = useState<Size | null>(spec.size ?? null);

  useLayoutEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    setField(el.closest<HTMLElement>("[data-slot='pane-field']"));
    if (spec.kind !== "picture") return;
    try {
      const saved = JSON.parse(
        window.localStorage.getItem(sizeKey(el, spec.key)) ?? "null",
      ) as Size | null;
      if (typeof saved?.width === "number" && typeof saved.height === "number") setSize(saved);
    } catch {
      /* storage blocked or unreadable: keep the default size */
    }
  }, [spec.key, spec.kind]);

  useEffect(() => {
    const el = rootRef.current;
    if (!el || !field) return;
    let frame: number | null = null;
    const notify = () => {
      if (frame !== null) cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        frame = null;
        field.dispatchEvent(new CustomEvent(MOVED, { detail: el }));
      });
    };
    const recompute = () => {
      setFolded(getComputedStyle(el).getPropertyValue("--floater-folded").trim() === "1");
      const next = clearShift(el, field, userSlide.current, dyRef.current);
      if (next !== dyRef.current) {
        dyRef.current = next;
        setDy(next);
        notify();
      }
    };
    const onMoved = (e: Event) => {
      if (e instanceof CustomEvent && e.detail === el) return;
      recompute();
    };
    const ro = new ResizeObserver(recompute);
    ro.observe(field);
    ro.observe(el);
    const scope = field.closest<HTMLElement>("[data-slot='pane-split']") ?? field;
    scope.querySelectorAll<HTMLElement>(PANE_OBSTACLES).forEach((o) => ro.observe(o));
    field
      .querySelectorAll<HTMLElement>(":scope > [data-slot='floater']")
      .forEach((s) => s !== el && ro.observe(s));
    const mo = new MutationObserver(recompute);
    mo.observe(field, { childList: true });
    field.addEventListener(MOVED, onMoved);
    recompute();
    return () => {
      if (frame !== null) cancelAnimationFrame(frame);
      ro.disconnect();
      mo.disconnect();
      field.removeEventListener(MOVED, onMoved);
    };
  }, [field, size]);

  useTeach(
    {
      kind: "views",
      label: spec.label,
      options: [
        { key: spec.key, label: spec.label, says: spec.says, active: spec.open, place: spec.place },
      ],
    },
    true,
    rootRef,
  );

  const corner: Corner = folded ? "br" : spec.place;

  const trackDrag = (
    e: ReactPointerEvent<HTMLDivElement>,
    onMove: (m: PointerEvent) => void,
    onDone?: () => void,
  ) => {
    if (e.button !== 0 || !field || !rootRef.current) return;
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    const el = rootRef.current;
    const end = () => {
      el.removeEventListener("pointermove", onMove);
      el.removeEventListener("pointerup", end);
      el.removeEventListener("pointercancel", end);
      onDone?.();
      field.dispatchEvent(new CustomEvent(MOVED, { detail: el }));
    };
    el.addEventListener("pointermove", onMove);
    el.addEventListener("pointerup", end);
    el.addEventListener("pointercancel", end);
  };

  const onGripDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!field || !rootRef.current) return;
    const gutter = gutterOf(field);
    const f = field.getBoundingClientRect();
    const r = rootRef.current.getBoundingClientRect();
    const startY = e.clientY;
    const startDy = dyRef.current;
    const baseTop = r.top - startDy;
    const minDy = f.top + gutter - baseTop;
    const maxDy = f.bottom - gutter - (baseTop + r.height);
    trackDrag(e, (m) => {
      userSlide.current = Math.round(
        Math.max(minDy, Math.min(maxDy, startDy + (m.clientY - startY))),
      );
      dyRef.current = userSlide.current;
      setDy(userSlide.current);
    });
  };

  const onResizeDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!field || !rootRef.current) return;
    const el = rootRef.current;
    const gutter = gutterOf(field);
    const f = field.getBoundingClientRect();
    const r = el.getBoundingClientRect();
    const availW = Math.max(64, f.width - gutter * 2);
    const availH = Math.max(40, f.height - gutter * 2);
    const sx = corner.endsWith("l") ? 1 : -1;
    const sy = corner.startsWith("t") ? 1 : -1;
    let latest: Size = { width: Math.round(r.width), height: Math.round(r.height) };
    trackDrag(
      e,
      (m) => {
        const fit = (v: number, min: number, max: number) =>
          Math.round(Math.max(Math.min(min, max), Math.min(max, v)));
        latest = {
          width: fit(r.width + sx * (m.clientX - e.clientX), 64, availW),
          height: fit(r.height + sy * (m.clientY - e.clientY), 40, availH),
        };
        setSize(latest);
      },
      () => {
        try {
          window.localStorage.setItem(sizeKey(el, spec.key), JSON.stringify(latest));
        } catch {
          /* storage blocked: the size lasts this session */
        }
      },
    );
  };

  const style: CSSProperties = {
    transform: dy ? `translateY(${dy}px)` : undefined,
    ...(!folded && size
      ? ({
          width: `${size.width}px`,
          height: `${size.height}px`,
          "--floater-content-w": "100%",
          "--floater-content-h": "100%",
        } as CSSProperties)
      : {}),
  };

  return (
    <KeyScope id={`floater:${spec.key}`} element={rootRef}>
      {spec.onOpenChange ? (
        <ScopeKeys
          keys={[
            {
              hotkey: "Escape",
              label: `close ${spec.label}`,
              callback: () => {
                focusQuiet(rootRef.current?.closest<HTMLElement>("[data-slot='pane']"));
                spec.onOpenChange?.(false);
              },
            },
          ]}
        />
      ) : null}
      <div
        ref={rootRef}
        role="region"
        aria-label={spec.label}
        tabIndex={-1}
        data-slot="floater"
        data-floater={spec.key}
        data-floater-kind={spec.kind}
        data-corner={corner}
        data-folded={folded ? "" : undefined}
        data-surface="artifact"
        style={style}
        className={`float-surface absolute z-popup flex flex-col overflow-hidden ${CORNER_POS[corner]}`}
        onPointerDown={(e) => {
          if (
            !(e.target as Element | null)?.closest("button, a, input, select, textarea, [tabindex]")
          )
            focusQuiet(rootRef.current);
        }}
      >
        {folded ? (
          <Popover>
            <PopoverTrigger kind="framed" className="t-small">
              {spec.label}
            </PopoverTrigger>
            <PopoverContent
              collisionBoundary={field}
              className="grid h-max w-max grid-cols-[minmax(0,1fr)] grid-rows-[minmax(0,1fr)] overflow-hidden p-0"
            >
              <ButtonKind value="quiet">{spec.render()}</ButtonKind>
            </PopoverContent>
          </Popover>
        ) : (
          <>
            <div
              data-slot="floater-grip"
              aria-label={`move ${spec.label}`}
              className="h-2 shrink-0 cursor-grab touch-none active:cursor-grabbing"
              onPointerDown={onGripDown}
            />
            <div
              data-slot="floater-content"
              className="h-(--floater-content-h,auto) min-h-0 w-(--floater-content-w,auto) min-w-0 flex-1 in-data-[floater-kind=picture]:[&>button]:size-full [&_:is(svg,canvas,[data-minimap=plane])]:max-h-full [&_:is(svg,canvas,[data-minimap=plane])]:max-w-full"
            >
              <ButtonKind value="quiet">{spec.render()}</ButtonKind>
            </div>
            {spec.kind === "picture" ? (
              <div
                data-slot="floater-resize"
                aria-label={`resize ${spec.label}`}
                className={`absolute size-3 touch-none ${RESIZE_POS[corner]}`}
                onPointerDown={onResizeDown}
              />
            ) : null}
          </>
        )}
      </div>
    </KeyScope>
  );
}
