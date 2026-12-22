import { Activity, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import { Rail } from "./rail.tsx";

type End = "start" | "end";
type Side = { floor?: number; fold?: string; collapseBelow?: number };
type Pose = { size: number; folded: End | null };
export type Ground = "page" | "artifact" | "recess" | "desk";

const GUTTER = 8;

const clampSize = (px: number, box: number, a: number, b: number, max = Infinity) =>
  Math.round(Math.max(a, Math.min(px, max, box - b - GUTTER)));

function saved(key: string, pose?: Pose): Pose | undefined {
  try {
    return pose ? void (localStorage[key] = JSON.stringify(pose)) : JSON.parse(localStorage[key]);
  } catch {}
}

type SplitProps = {
  id?: string;
  axis: "row" | "column";
  sized: { side: End; px: number; max?: number };
  size?: number;
  onSize?(px: number): void;
  folded?: End | null;
  onFold?(side: End | null): void;
  ground?: Ground;
} & Record<End, ReactNode> &
  Partial<Record<`${End}Side`, Side>>;

export function Split(p: SplitProps) {
  const key = p.id && `pe.split.${p.id}`;
  const [own, setOwn] = useState(() => (key && saved(key)) || { size: p.sized.px, folded: null });
  const pose = { size: p.size ?? own.size, folded: p.folded !== undefined ? p.folded : own.folded };
  const save = (next: { size: number } | { folded: End | null }) => {
    setOwn({ ...pose, ...next });
    if (key) saved(key, { ...pose, ...next });
    if ("size" in next) p.onSize?.(next.size);
    else p.onFold?.(next.folded);
  };
  const row = p.axis === "row";
  const ends = ["start", "end"] as const;
  const sides = ends.map((e) => p[`${e}Side`] ?? {});
  const floors = sides.map((s) => s.floor ?? (row ? 220 : 80));
  const s = ends.indexOf(p.sized.side);
  const [a, b, max, dir] = [floors[s]!, floors[1 - s]!, p.sized.max, s ? -1 : 1];
  const measure = (seam: HTMLElement) => {
    const side = seam.parentElement!.children[2 * s] as HTMLElement;
    const px = (el: HTMLElement) => (row ? el.offsetWidth : el.offsetHeight);
    return { side, box: px(seam.parentElement!), at: px(side) };
  };
  const foldable = ends.find((_, i) => sides[i]!.fold);
  const collapse = sides.map((x, i) => (x.fold ? (x.collapseBelow ?? floors[i]!) : -Infinity));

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
      const under = ends.find((_, i) => (i === s ? px : box - px - GUTTER) < collapse[i]!);
      save(under ? { folded: under } : { size: clampSize(px, box, a, b, max) });
    };
  };
  const keys = (e: KeyboardEvent<HTMLElement>) => {
    const { box, at } = measure(e.currentTarget);
    const step = { ArrowLeft: -8, ArrowUp: -8, ArrowRight: 8, ArrowDown: 8 }[e.key];
    const to = step ? at + dir * step : { Home: a, End: max ?? box }[e.key];
    if (to !== undefined) (e.preventDefault(), save({ size: clampSize(to, box, a, b, max) }));
    if (e.key === "Enter" && foldable) save({ folded: foldable });
  };
  const size = Math.min(pose.size, max ?? Infinity);
  const seam = {
    role: "separator",
    tabIndex: 0,
    "aria-orientation": row ? "vertical" : "horizontal",
    "aria-valuenow": size,
    "aria-valuemin": a,
    "aria-valuemax": max,
    onPointerDown: drag,
    onKeyDown: keys,
    className: `flex-none basis-gutter ${row ? "cursor-col-resize" : "cursor-row-resize"}`,
  } as const;

  const side = (i: 0 | 1) => {
    const folded = pose.folded === ends[i];
    const basis = `clamp(${a}px, var(--drag, ${size}px), 100% - ${b + GUTTER}px)`;
    const flex = folded ? "0 0 var(--rail-h)" : pose.folded || i !== s ? "1e9 1 0" : `1 0 ${basis}`;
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
            className={`flex-1 px-2 ${row ? "[writing-mode:vertical-rl]" : ""}`}
          />
        )}
        <Activity mode={folded ? "hidden" : "visible"}>{p[ends[i]]}</Activity>
      </div>
    );
  };
  return (
    <div
      data-ground={p.ground}
      className={`flex min-h-0 min-w-0 flex-1 ${row ? "flex-wrap" : "flex-col"}`}
    >
      {side(0)}
      <div className="flex-none basis-gutter" {...(pose.folded ? {} : seam)} />
      {side(1)}
    </div>
  );
}
