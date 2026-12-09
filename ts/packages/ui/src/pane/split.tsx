/** Split: a binary, hand-rolled splitter (SPEC B3–B13 as amended: controlled size and fold, no B5). */
import { Activity, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import { Rail } from "./rail.tsx";

type End = "start" | "end";
/** `fold` names the lip and makes the side foldable; it folds when dragged below `collapseBelow`. */
type Side = { floor?: number; fold?: string; collapseBelow?: number };
type Pose = { size: number; folded: End | null };
export type Ground = "page" | "artifact" | "recess" | "desk";

const GUTTER = 8; // ground's --spacing-gutter

/** The sized side's px: at least its floor, at most `max` and the box less the other floor. */
export const clampSize = (px: number, box: number, a: number, b: number, max = Infinity) =>
  Math.round(Math.max(a, Math.min(px, max, box - b - GUTTER)));

export function Split(p: {
  id?: string; // persistence key when uncontrolled
  axis: "row" | "column";
  sized: { side: End; px: number; max?: number };
  size?: number;
  onSize?(px: number): void;
  folded?: End | null;
  onFold?(side: End | null): void;
  start: ReactNode;
  end: ReactNode;
  startSide?: Side;
  endSide?: Side;
  ground?: Ground;
}) {
  const key = `pe.split.${p.id}`;
  const [own, setOwn] = useState<Pose>(() => {
    try {
      return JSON.parse(p.id && localStorage[key]); // prerender and a refusing store both throw here
    } catch {
      return { size: p.sized.px, folded: null };
    }
  });
  const pose = { size: p.size ?? own.size, folded: p.folded !== undefined ? p.folded : own.folded };
  const save = (next: Partial<Pose>) => {
    setOwn({ ...pose, ...next });
    try {
      if (p.id) localStorage[key] = JSON.stringify({ ...pose, ...next });
    } catch {}
    if (next.size !== undefined) p.onSize?.(next.size);
    if (next.folded !== undefined) p.onFold?.(next.folded);
  };
  const row = p.axis === "row";
  const ends = ["start", "end"] as const;
  const sides = [p.startSide ?? {}, p.endSide ?? {}];
  const floors = sides.map((s) => s.floor ?? (row ? 220 : 80));
  const s = p.sized.side === "start" ? 0 : 1;
  const [a, b, max, dir] = [floors[s]!, floors[1 - s]!, p.sized.max, s ? -1 : 1];
  /** Box, sized side and its drawn px, read once per gesture. */
  const measure = (seam: HTMLElement) => {
    const side = seam.parentElement!.children[2 * s] as HTMLElement;
    const px = (el: HTMLElement) => (row ? el.offsetWidth : el.offsetHeight);
    return { side, box: px(seam.parentElement!), at: px(side) };
  };
  const cursor = row ? "cursor-col-resize" : "cursor-row-resize";
  const foldable = ends.find((_, i) => sides[i]!.fold);

  // Preview writes a non-inheriting --drag on the sized side (no React render); release commits.
  const drag = (e: PointerEvent<HTMLElement>) => {
    const seam = e.currentTarget;
    const { side, box, at } = measure(seam);
    const from = row ? e.clientX : e.clientY;
    let px = at;
    seam.setPointerCapture(e.pointerId);
    seam.onpointermove = (m) => {
      px = at + dir * ((row ? m.clientX : m.clientY) - from);
      side.style.setProperty("--drag", `${px}px`);
    };
    seam.onlostpointercapture = () => {
      seam.onpointermove = seam.onlostpointercapture = null;
      side.style.removeProperty("--drag");
      const drawn = s ? [box - px - GUTTER, px] : [px, box - px - GUTTER];
      const under = ends.find(
        (_, i) => sides[i]!.fold && drawn[i]! < (sides[i]!.collapseBelow ?? floors[i]!),
      );
      if (under) save({ folded: under });
      else save({ size: clampSize(px, box, a, b, max) });
    };
  };
  const keys = (e: KeyboardEvent<HTMLElement>) => {
    const { box, at } = measure(e.currentTarget);
    const step = { ArrowLeft: -8, ArrowUp: -8, ArrowRight: 8, ArrowDown: 8 }[e.key];
    const to = step ? at + dir * step : { Home: a, End: max ?? box }[e.key];
    if (to !== undefined) save({ size: clampSize(to, box, a, b, max) });
    if (e.key === "Enter" && foldable) save({ folded: foldable });
    if (to !== undefined) e.preventDefault();
  };
  const basis = `clamp(${a}px, var(--drag, ${Math.min(pose.size, max ?? Infinity)}px), 100% - ${b + GUTTER}px)`;
  const seam = {
    role: "separator",
    tabIndex: 0,
    "aria-orientation": row ? "vertical" : "horizontal",
    "aria-valuenow": Math.min(pose.size, max ?? Infinity),
    "aria-valuemin": a,
    "aria-valuemax": max,
    onPointerDown: drag,
    onKeyDown: keys,
  } as const;

  // One wrapper per side at a fixed position, so fold and reopen never remount the content (B11).
  // Size containment: content never sizes a side, so an inner floor never widens it (COHESION 18).
  const side = (i: 0 | 1) => {
    const folded = pose.folded === ends[i];
    const flex = folded
      ? "0 0 var(--rail-h)"
      : pose.folded
        ? "1 1 0"
        : i === s
          ? `1 0 ${basis}`
          : "1e9 1 0";
    return (
      <div
        data-folded={folded ? sides[i]!.fold : undefined}
        style={{ flex, [row ? "minWidth" : "minHeight"]: pose.folded || i === s ? 0 : floors[i] }}
        className="flex contain-size"
      >
        {folded && (
          <Rail
            {...{ as: "button", head: `${i ? "‹" : "›"} ${sides[i]!.fold}` }}
            onClick={() => save({ folded: null })}
            className={`flex-1 px-2 ${row ? "pe-lip" : ""}`}
          />
        )}
        <Activity mode={folded ? "hidden" : "visible"}>{p[ends[i]]}</Activity>
      </div>
    );
  };
  // A row split wraps (stacks) when the two floors no longer fit (B4); wrapped lines share the height.
  return (
    <div
      data-ground={p.ground}
      className={`flex min-h-0 min-w-0 flex-1 ${row ? "flex-wrap" : "flex-col"}`}
    >
      {side(0)}
      <div
        {...(pose.folded ? {} : seam)}
        className={`flex-none basis-gutter ${pose.folded ? "" : cursor}`}
      />
      {side(1)}
    </div>
  );
}
