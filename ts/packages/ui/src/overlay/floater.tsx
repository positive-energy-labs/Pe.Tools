import { face } from "./popover.tsx";
import { useEffect, useId, useRef, type PointerEvent, type ReactNode } from "react";

type Size = [number, number];
const flip: Record<string, string> = { top: "bottom", bottom: "top", left: "right", right: "left" };
// A side's name, typed as one fixed side so the object still reads as CSS properties.
const at = (y: string, x: string, v: string | number) => ({ [y as "top"]: v, [x as "left"]: v });
// Fit the chosen size to the field without overwriting it (#22). A legend has no --min-w, so its
// size is invalid at computed time and falls back to auto.
const fit = (a: string, u: string) =>
  `clamp(var(--min-${a}), var(--${a}, var(--min-${a})), 100${u} - 2 * var(--spacing-gutter))`;
// No resize, nothing stored, or storage refused: CSS keeps the minimum size, and a dragged size
// still holds for this session.
const quiet = (f: () => unknown) => {
  try {
    f();
  } catch {}
};

/**
 * Pane-corner furniture, absolute in the pane's `field` container: not the top layer, so it stays
 * under every popover and hides with its pane. Below the field's fold size the body gives way to a
 * labelled button whose `commandfor` opens that same body as a popover (#23, zero JS). `resize` adds
 * one grip at the opposite corner of the unfolded body only; the chosen size persists under `key` and
 * CSS fits it to the field.
 */
export function Floater(p: {
  corner: "tl" | "tr" | "bl" | "br";
  label: string;
  resize?: { key: string; min: Size; max: Size };
  children: ReactNode;
}) {
  const id = useId();
  const ref = useRef<HTMLDivElement>(null);
  const resize = p.resize;

  const applySize = ([w, h]: Size) => {
    const el = ref.current;
    if (!el || !resize) return;
    el.style.setProperty("--w", `${Math.min(w, resize.max[0])}px`);
    el.style.setProperty("--h", `${Math.min(h, resize.max[1])}px`);
  };

  useEffect(() => {
    if (!resize) return;
    quiet(() => {
      const raw = localStorage.getItem(resize.key);
      if (!raw) return;
      const parsed: unknown = JSON.parse(raw);
      if (
        Array.isArray(parsed) &&
        parsed.length === 2 &&
        typeof parsed[0] === "number" &&
        typeof parsed[1] === "number"
      ) {
        applySize([parsed[0], parsed[1]]);
      }
    });
  }, [resize?.key]);

  // The floater's two sides; the grip sits across both, its glyph and drag mirrored to match.
  const y = p.corner[0] === "t" ? "top" : "bottom";
  const x = p.corner[1] === "l" ? "left" : "right";
  const sx = x === "left" ? 1 : -1;
  const sy = y === "top" ? 1 : -1;

  const drag = (e: PointerEvent<HTMLElement>) => {
    const grip = e.currentTarget;
    const box = ref.current;
    if (!box || !resize) return;
    const startW = box.offsetWidth;
    const startH = box.offsetHeight;
    grip.setPointerCapture(e.pointerId);
    grip.onpointermove = (moveEvent) => {
      applySize([
        startW + sx * (moveEvent.clientX - e.clientX),
        startH + sy * (moveEvent.clientY - e.clientY),
      ]);
    };
    grip.onlostpointercapture = () => {
      grip.onpointermove = null;
      quiet(() => {
        localStorage.setItem(resize.key, JSON.stringify([box.offsetWidth, box.offsetHeight]));
      });
    };
  };

  const [mw, mh] = resize?.min.map((v) => `${v}px`) ?? [];
  const style = { ...at(y, x, "var(--spacing-gutter)"), "--min-w": mw, "--min-h": mh };
  // The grip glyph: a bottom-right corner of two ink strokes.
  const glyph = "absolute size-3 touch-none border-r-2 border-b-2";
  const scale = `${sx} ${sy}`;
  const cursor = sx === sy ? "nwse-resize" : "nesw-resize";
  const gs = { ...at(flip[y], flip[x], 0), scale, cursor };
  return (
    <div ref={ref} className="absolute" style={style}>
      <button
        {...{ commandfor: id, command: "toggle-popover", "data-control": "framed" }}
        className="hidden [@container_field_(inline-size<30rem)_or_(block-size<20rem)]:block"
      >
        {p.label}
      </button>
      <div
        {...{ id, popover: "auto", "aria-label": p.label }}
        style={{ inlineSize: fit("w", "cqi"), blockSize: fit("h", "cqb") }}
        className={`${face} min-h-0! not-open:relative not-open:block not-open:opacity-100 [@container_field_(inline-size<30rem)_or_(block-size<20rem)]:not-open:hidden`}
      >
        {p.children}
        {/* Inside the body, so a fold hides the grip with it; open as a popover (only ever folded),
            the body takes no resize either. */}
        {resize && (
          <span className={`${glyph} [:popover-open>&]:hidden`} style={gs} onPointerDown={drag} />
        )}
      </div>
    </div>
  );
}
