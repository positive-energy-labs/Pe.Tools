import { face } from "./popover.tsx";
import { useEffect, useId, useRef, type PointerEvent, type ReactNode } from "react";

type Size = [number, number];
const side = { t: "top", b: "bottom", l: "left", r: "right" } as const;
// Fit the chosen size to the field without overwriting it (#22). A legend has no --min-w, so its
// size is invalid at computed time and falls back to auto.
const fit = (a: string, u: string) =>
  `clamp(var(--min-${a}), var(--${a}, var(--min-${a})), 100${u} - 2 * var(--spacing-gutter))`;
const at = (c: string, inset: string) => ({
  [side[c[0] as "t"]]: inset,
  [side[c[1] as "l"]]: inset,
});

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
  useEffect(() => {
    try {
      size(JSON.parse(localStorage.getItem(r!.key)!));
    } catch {} // no resize, nothing stored, or storage refused: CSS keeps the minimum size
  }, [r?.key]);
  const grip = `${p.corner[0] === "t" ? "b" : "t"}${p.corner[1] === "l" ? "r" : "l"}`;
  const [sx, sy] = [grip[1] === "l" ? -1 : 1, grip[0] === "t" ? -1 : 1];
  const drag = (e: PointerEvent<HTMLElement>) => {
    const [g, f] = [e.currentTarget, ref.current!];
    const [w, h] = [f.offsetWidth, f.offsetHeight];
    g.setPointerCapture(e.pointerId);
    g.onpointermove = (m) =>
      size([w + sx * (m.clientX - e.clientX), h + sy * (m.clientY - e.clientY)]);
    g.onlostpointercapture = () => {
      g.onpointermove = null;
      try {
        localStorage.setItem(r!.key, JSON.stringify([f.offsetWidth, f.offsetHeight]));
      } catch {} // the size still holds for this session
    };
  };
  const [mw, mh] = r?.min.map((v) => `${v}px`) ?? [];
  const style = { ...at(p.corner, "var(--spacing-gutter)"), "--min-w": mw, "--min-h": mh };
  // The grip glyph: a bottom-right corner of two ink strokes, mirrored into the grip's corner.
  const glyph = "absolute size-3 touch-none border-r-2 border-b-2";
  const flip = `${sx} ${sy}`;
  const gs = { ...at(grip, "0"), scale: flip, cursor: sx === sy ? "nwse-resize" : "nesw-resize" };
  return (
    <div ref={ref} className="absolute" style={style}>
      <button
        {...{ commandfor: id, command: "toggle-popover" }}
        className="hidden [@container_field_(inline-size<30rem)_or_(block-size<20rem)]:block"
      >
        {p.label}
      </button>
      <div
        {...{ id, popover: "auto", "aria-label": p.label }}
        style={{ inlineSize: fit("w", "cqi"), blockSize: fit("h", "cqb") }}
        className={`${face} not-open:relative not-open:block not-open:opacity-100 [@container_field_(inline-size<30rem)_or_(block-size<20rem)]:not-open:hidden`}
      >
        {p.children}
      </div>
      {r && <span className={glyph} style={gs} onPointerDown={drag} />}
    </div>
  );
}
