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
 * one grip at the opposite corner; the chosen size persists under `key` and CSS fits it to the field.
 */
export function Floater(p: {
  corner: "tl" | "tr" | "bl" | "br";
  label: string;
  resize?: { key: string; min: Size; max: Size };
  children: ReactNode;
}) {
  const [id, ref, r] = [useId(), useRef<HTMLDivElement>(null), p.resize];
  const size = ([w, h]: Size) =>
    (ref.current!.style.cssText += `--w:${Math.min(w, r!.max[0])}px;--h:${Math.min(h, r!.max[1])}px`);
  useEffect(() => quiet(() => size(JSON.parse(localStorage.getItem(r!.key)!))), [r?.key]);
  // The floater's two sides; the grip sits across both, its glyph and drag mirrored to match.
  const [y, x] = [p.corner[0] === "t" ? "top" : "bottom", p.corner[1] === "l" ? "left" : "right"];
  const [sx, sy] = [x === "left" ? 1 : -1, y === "top" ? 1 : -1];
  const drag = (e: PointerEvent<HTMLElement>) => {
    const [g, f] = [e.currentTarget, ref.current!];
    const [w, h] = [f.offsetWidth, f.offsetHeight];
    g.setPointerCapture(e.pointerId);
    g.onpointermove = (m) =>
      size([w + sx * (m.clientX - e.clientX), h + sy * (m.clientY - e.clientY)]);
    g.onlostpointercapture = () => {
      g.onpointermove = null;
      quiet(() => localStorage.setItem(r!.key, JSON.stringify([f.offsetWidth, f.offsetHeight])));
    };
  };
  const [mw, mh] = r?.min.map((v) => `${v}px`) ?? [];
  const style = { ...at(y, x, "var(--spacing-gutter)"), "--min-w": mw, "--min-h": mh };
  // The grip glyph: a bottom-right corner of two ink strokes.
  const glyph = "absolute size-3 touch-none border-r-2 border-b-2";
  const [scale, cursor] = [`${sx} ${sy}`, sx === sy ? "nwse-resize" : "nesw-resize"];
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
      </div>
      {r && <span className={glyph} style={gs} onPointerDown={drag} />}
    </div>
  );
}
