import { useLayoutEffect, useMemo, useRef, useState, type PointerEvent } from "react";
import { viewportProject } from "@pe/web-kernel/scene/projection";
import { fitDistance, HALF_FOV_TAN } from "@pe/web-kernel/scene/orbit";
import { Button, Switcher } from "@pe/ui/write";
import { Scan, ZoomIn, ZoomOut } from "lucide-react";
import {
  box,
  center,
  clamp,
  corners,
  faces,
  keep,
  tone,
  tray,
  beam,
  joist,
  type Solid,
  type Result,
  type Point,
} from "./garage";

export const looks = {
  Axon: [-63, 30],
  Plan: [-90, 90],
  Elevation: [-90, 0],
  End: [0, 0],
} as const;
export type View = keyof typeof looks;
export const pose = (view: View = "Axon") => ({
  yaw: Number(looks[view][0]),
  elev: Number(looks[view][1]),
  scale: 1,
  dx: 0,
  dy: 0,
});
export type Camera = ReturnType<typeof pose>;
export function CameraBar({ camera, change }: { camera: Camera; change: (c: Camera) => void }) {
  const active = Object.entries(looks).find(
    ([, v]) => v[0] === camera.yaw && v[1] === camera.elev,
  )?.[0];
  return (
    <div className="as-row">
      <Switcher
        label="View direction"
        value={active ?? ""}
        options={Object.keys(looks).map((value) => ({ value, label: value }))}
        onChange={(v) => change(pose(v as View))}
      />
      <Button
        kind="quiet"
        iconOnly
        icon={<ZoomOut size={15} />}
        label="Zoom out"
        onPress={() => change({ ...camera, scale: Math.max(0.4, camera.scale / 1.2) })}
      />
      <Button
        kind="quiet"
        iconOnly
        icon={<ZoomIn size={15} />}
        label="Zoom in"
        onPress={() => change({ ...camera, scale: Math.min(5, camera.scale * 1.2) })}
      />
      <Button
        kind="quiet"
        iconOnly
        icon={<Scan size={15} />}
        label="Fit drawing"
        onPress={() => change({ ...camera, scale: 1, dx: 0, dy: 0 })}
      />
    </div>
  );
}
const bounds = { minX: -1, maxX: 33, minY: -1, maxY: 17, minZ: 0, maxZ: 14 };
type XY = [number, number];
type Project = (p: Point) => XY;
const path = (p: Project, points: Point[]) => "M" + points.map((v) => p(v).join(",")).join("L");
function projection(camera: Camera, width: number, height: number) {
  const { yaw, elev, scale, dx, dy } = camera;
  const a = (yaw * Math.PI) / 180,
    b = (elev * Math.PI) / 180;
  const eye = [Math.cos(a) * Math.cos(b), Math.sin(a) * Math.cos(b), Math.sin(b)];
  const w = 34 * Math.abs(Math.sin(a)) + 18 * Math.abs(Math.cos(a));
  const h =
    (34 * Math.abs(Math.cos(a)) + 18 * Math.abs(Math.sin(a))) * Math.sin(b) + 14 * Math.cos(b);
  const px = Math.max(0.01, Math.min(width / (w + 3), height / (h + 2)) * scale);
  const fn = viewportProject(
    {
      kind: "orbit",
      projection: "parallel",
      yaw,
      elev,
      pivot: [16, 8, 7],
      zoom: (fitDistance(bounds) * HALF_FOV_TAN * 2 * px) / height,
    },
    bounds,
    { width, height },
  );
  // Parallel projection is affine. Sample the basis once for all vertices and its drag inverse.
  const o = fn([16, 8, 7])!;
  const axes = [
    [17, 8, 7],
    [16, 9, 7],
    [16, 8, 8],
  ].map((v) => fn(v)!.map((n, i) => n - o[i]));
  const [x, y, z] = axes;
  const p: Project = ([u, v, t]) => [
    o[0] + (u - 16) * x[0] + (v - 8) * y[0] + (t - 7) * z[0] + dx * width,
    o[1] + (u - 16) * x[1] + (v - 8) * y[1] + (t - 7) * z[1] + dy * height,
  ];
  const move = (point: Point, mx: number, my: number, lift: boolean): Point => {
    const vertical = lift || elev < 8,
      i = vertical && Math.abs(x[0]) < Math.abs(y[0]) ? 1 : 0,
      j = vertical ? 2 : 1;
    const [ax, ay] = axes[i],
      [bx, by] = axes[j],
      det = ax * by - bx * ay;
    const next: Point = [...point];
    if (Math.abs(det) > 0.01) {
      next[i] += (mx * by - my * bx) / det;
      next[j] += (my * ax - mx * ay) / det;
    } else next[2] -= my / px;
    return next;
  };
  return { p, move, eye, px };
}
type Projection = ReturnType<typeof projection>;
const edges = [
  [0, 1],
  [1, 3],
  [3, 2],
  [2, 0],
  [4, 5],
  [5, 7],
  [7, 6],
  [6, 4],
  [0, 4],
  [1, 5],
  [2, 6],
  [3, 7],
];
function wire(p: Project, s: Solid) {
  const c = corners(s);
  return edges.map(([a, b]) => path(p, [c[a], c[b]])).join("");
}
function Body({
  s,
  projection,
  paint = "var(--line)",
  detail = false,
}: {
  s: Solid;
  projection: Projection;
  paint?: string;
  detail?: boolean;
}) {
  const { p, eye } = projection,
    c = corners(s);
  const axis = s.hi
    .map((v, i) => v - s.lo[i])
    .indexOf(Math.max(...s.hi.map((v, i) => v - s.lo[i])));
  return (
    <g strokeLinejoin="round">
      {faces.map((f, i) => {
        const dim = Math.floor(i / 2);
        if ((i % 2 === 0 ? -1 : 1) * eye[dim] < 0.0001) return null;
        const [a, b, , d] = f.map((n) => c[n]);
        const end = a[axis] !== b[axis] ? b : d;
        const other = end === b ? d : b;
        const seams = detail && dim !== axis ? Math.floor(Math.abs(end[axis] - a[axis]) / 2) : 0;
        return (
          <g key={i}>
            <path
              d={
                path(
                  p,
                  f.map((n) => c[n]),
                ) + "Z"
              }
              fill={
                dim === 2 ? paint : `color-mix(in srgb,${paint},var(--ink) ${dim === 0 ? 26 : 13}%)`
              }
            />
            {Array.from({ length: seams }, (_, k) => {
              const offset = ((end[axis] - a[axis]) * (k + 1)) / (seams + 1);
              const left: Point = [...a],
                right: Point = [...other];
              left[axis] += offset;
              right[axis] += offset;
              return <path key={k} d={path(p, [left, right])} opacity=".65" />;
            })}
          </g>
        );
      })}
    </g>
  );
}
const equipment: Solid[] = [];
for (const [x, y] of [
  [-0.8, 5],
  [29, 8.2],
]) {
  const name = x < 0 ? "Air handler · AHU-7" : "Supply plenum · SP-7";
  equipment.push(box(name, x, y, 0.3, x + 3.8, y + 4, 11.3));
  for (const z of [0.3, 3, 7.6, 11.3])
    equipment.push(box(name, x - 0.08, y - 0.08, z, x + 3.88, y + 4.08, z + 0.13));
  for (let i = 0; i < 12; i++)
    equipment.push(box(name, x + 0.35, y - 0.1, 4 + i * 0.22, x + 3.45, y, 4.07 + i * 0.22));
}
for (const x of [1, 16, 31]) {
  equipment.push(
    box("Concrete pier", x - 0.55, 15, 0, x + 0.55, 16.1, 13.7),
    box("Column base", x - 0.85, 14.7, 0, x + 0.85, 16.4, 0.48),
  );
}
for (const y of [2.4, 3.2]) {
  equipment.push(box("CHW header", 0.3, y, 6, 31.7, y + 0.36, 6.36));
  for (let x = 2; x < 32; x += 4)
    equipment.push(box("Pipe coupling", x, y - 0.05, 5.95, x + 0.17, y + 0.41, 6.41));
}
for (const x of [6, 14, 24, 28]) {
  equipment.push(
    box("Pipe support", x, 2, 0, x + 0.18, 2.2, 5.8),
    box("Pipe support", x, 1.9, 5.8, x + 0.18, 4, 6),
  );
}
function decorate(s: Solid): Solid[] {
  const {
    name,
    lo: [x, y, z],
    hi: [X, Y, Z],
  } = s;
  if (name === beam || name === joist)
    return [
      box(name, x, y, z, X, Y, z + 0.1),
      box(name, (x + X) / 2 - 0.06, y, z + 0.1, (x + X) / 2 + 0.06, Y, Z - 0.1),
      box(name, x, y, Z - 0.1, X, Y, Z),
    ];
  if (name === tray)
    return [
      box(name, x, y, z, x + 0.14, Y, Z),
      box(name, X - 0.14, y, z, X, Y, Z),
      ...Array.from({ length: Math.floor(Y - y) }, (_, i) =>
        box(name, x, y + i, z, X, y + i + 0.15, z + 0.14),
      ),
    ];
  return [s];
}
export type Clip = { left: number; right: number; top: number; bottom: number };
export const full: Clip = { left: -1, right: 33, top: 14, bottom: 0 };
function cut(s: Solid, c: Clip) {
  const {
    lo: [x, y, z],
    hi: [X, Y, Z],
  } = s;
  if (x >= c.right || X <= c.left || z >= c.top || Z <= c.bottom) return null;
  return box(
    s.name,
    Math.max(x, c.left),
    y,
    Math.max(z, c.bottom),
    Math.min(X, c.right),
    Y,
    Math.min(Z, c.top),
  );
}
function Context({
  world,
  projection,
  clip,
  context,
  selected,
}: {
  world: Solid[];
  projection: Projection;
  clip: Clip;
  context: string;
  selected?: string;
}) {
  const { p, eye } = projection;
  const depth = (s: Solid) => center(s).reduce((sum, v, i) => sum + v * eye[i], 0);
  const parts = [...equipment, ...world.flatMap(decorate)]
    .filter(
      (s) =>
        context === "all" ||
        s.name === selected ||
        (context === "structural" &&
          [beam, joist, "Concrete pier", "Column base"].includes(s.name)),
    )
    .map((s) => cut(s, clip))
    .filter((s) => s !== null)
    .sort((a, b) => depth(a) - depth(b));
  const slab = box("Garage slab", -1, -1, -0.38, 33, 17, 0);
  return (
    <>
      <g stroke="var(--edge)" strokeWidth=".8">
        <Body s={slab} projection={projection} paint="var(--artifact)" />
        <path
          stroke="var(--line)"
          fill="none"
          strokeWidth=".65"
          d={Array.from(
            { length: 17 },
            (_, i) =>
              path(p, [
                [i * 2, -1, 0],
                [i * 2, 17, 0],
              ]) +
              (i <= 8
                ? path(p, [
                    [-1, i * 2, 0],
                    [33, i * 2, 0],
                  ])
                : ""),
          ).join("")}
        />
        {[-1, 7, 15, 23, 31].map((x, i) => (
          <g key={i}>
            <path
              d={path(p, [
                [x, -2, 0],
                [x, 18, 0],
              ])}
              strokeDasharray="9 3 2 3"
            />
            <text
              x={p([x, -2, 0])[0]}
              y={p([x, -2, 0])[1] + 12}
              textAnchor="middle"
              stroke="none"
              fill="var(--ink-mute)"
            >
              {i + 1}
            </text>
          </g>
        ))}
      </g>
      <g fill="var(--shade)" opacity=".55">
        {parts
          .filter((s) => s.hi[0] - s.lo[0] > 0.4)
          .map((s, i) => (
            <path
              key={i}
              d={
                path(
                  p,
                  [0, 1, 3, 2].map((k) => {
                    const [x, y] = corners(s)[k];
                    return [x + 0.35, y + 0.5, 0];
                  }),
                ) + "Z"
              }
            />
          ))}
      </g>
      {parts.map((s, i) => (
        <g
          key={i}
          data-object={s.name}
          stroke={s.name === selected ? "var(--ink)" : "var(--ink-mute)"}
          strokeWidth={s.name === selected ? 1.4 : 0.75}
          opacity={s.name === keep ? 0.45 : 1}
        >
          <title>{s.name}</title>
          <Body
            s={s}
            projection={projection}
            detail
            paint={
              s.name === keep
                ? "var(--caution)"
                : s.name === selected
                  ? "var(--edge)"
                  : "var(--artifact)"
            }
          />
        </g>
      ))}
    </>
  );
}
export type Handle = {
  label: string;
  at: Point;
  onMove: (point: Point) => void;
  select?: () => void;
};
type Mark = { text: string; at: Point; offset?: XY };
type Props = {
  world: Solid[];
  route: Result;
  camera: Camera;
  change?: (camera: Camera) => void;
  clip?: Clip;
  context?: string;
  selected?: string;
  pick?: (s: string) => void;
  handles?: Handle[];
  marks?: Mark[];
  ghost?: Result;
  wires?: Solid[];
  cells?: Solid[];
  section?: number;
  placing?: (point: Point) => void;
  lift?: boolean;
  quiet?: boolean;
};
export function Stage({
  world,
  route,
  camera,
  change,
  clip = full,
  context = "all",
  selected,
  pick,
  handles = [],
  marks = [],
  ghost,
  wires = [],
  cells = [],
  section,
  placing,
  lift = false,
  quiet = false,
}: Props) {
  const node = useRef<HTMLDivElement>(null);
  const [size, resize] = useState({ width: 800, height: 500 });
  const { width, height } = size;
  const projectionNow = useMemo(() => projection(camera, width, height), [camera, width, height]);
  const { p, px } = projectionNow;
  const drag = useRef<{
    camera: Camera;
    start: XY;
    pan: boolean;
    item?: Handle;
    subject?: string;
    lift: boolean;
    moved: boolean;
  } | null>(null);
  useLayoutEffect(() => {
    const el = node.current!;
    const observer = new ResizeObserver(([e]) => {
      if (e.contentRect.width && e.contentRect.height)
        resize({ width: e.contentRect.width, height: e.contentRect.height });
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    const el = node.current!;
    const wheel = (e: WheelEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (change)
        change({ ...camera, scale: clamp(camera.scale * Math.exp(-e.deltaY * 0.001), 0.4, 5) });
    };
    el.addEventListener("wheel", wheel, { passive: false });
    return () => {
      el.removeEventListener("wheel", wheel);
    };
  }, [camera, change]);
  function down(e: PointerEvent<HTMLDivElement>) {
    if (!e.isPrimary || e.button > 2) return;
    const target = e.target as Element;
    const handle = target.closest<HTMLElement>("[data-handle]")?.dataset.handle;
    const item = e.button === 0 ? handles.find((h) => h.label === handle) : undefined;
    item?.select?.();
    drag.current = {
      camera,
      start: [e.clientX, e.clientY],
      pan: e.button !== 0 || e.shiftKey,
      item,
      subject: target.closest<SVGElement>("[data-object]")?.dataset.object,
      lift: lift || e.altKey,
      moved: false,
    };
    e.currentTarget.setPointerCapture(e.pointerId);
  }
  function move(e: PointerEvent<HTMLDivElement>) {
    const d = drag.current;
    if (!d || !e.currentTarget.hasPointerCapture(e.pointerId)) return;
    const dx = e.clientX - d.start[0],
      dy = e.clientY - d.start[1];
    if (!d.moved && Math.hypot(dx, dy) < 3) return;
    d.moved = true;
    if (d.item) {
      d.item.onMove(projectionNow.move(d.item.at, dx, dy, d.lift));
      return;
    }
    const c = d.camera;
    change?.(
      d.pan
        ? { ...c, dx: c.dx + dx / width, dy: c.dy + dy / height }
        : { ...c, yaw: c.yaw - dx * 0.4, elev: clamp(c.elev + dy * 0.35, 0, 90) },
    );
  }
  function up(e: PointerEvent<HTMLDivElement>) {
    const d = drag.current;
    if (d && !d.moved && !d.item) {
      if (placing) {
        const rect = e.currentTarget.getBoundingClientRect(),
          at: Point = [16, 8, 10.2],
          origin = p(at);
        placing(
          projectionNow.move(
            at,
            e.clientX - rect.left - origin[0],
            e.clientY - rect.top - origin[1],
            false,
          ),
        );
      } else if (d.subject) pick?.(d.subject);
    }
    drag.current = null;
  }
  const background = useMemo(
    () => <Context {...{ world, projection: projectionNow, clip, context, selected }} />,
    [world, projectionNow, clip, context, selected],
  );
  const s = route.nearest;
  const witness = cut(s.o, clip);
  const scale = px > 28 ? 2 : 5;
  const cutApplied =
    clip.left !== full.left ||
    clip.right !== full.right ||
    clip.top !== full.top ||
    clip.bottom !== full.bottom;
  return (
    <div
      ref={node}
      className="as-drawing"
      data-placing={!!placing}
      onPointerDown={down}
      onPointerMove={move}
      onPointerUp={up}
      onLostPointerCapture={() => (drag.current = null)}
      onContextMenu={(e) => e.preventDefault()}
    >
      <svg
        width={width}
        height={height}
        role="img"
        aria-label="East Garage mechanical room, proposed SA-7 duct and observed obstructions"
        data-geometry="host-internal-ft"
      >
        {background}
        <g fill="none" stroke="var(--ink-2)" strokeDasharray="6 4">
          {ghost?.legs.map(({ solid }, i) => {
            const clipped = cut(solid, clip);
            return clipped && <path key={i} d={wire(p, clipped)} />;
          })}
        </g>
        <g fill="none" stroke="var(--viz-1)" strokeWidth="1.1" data-duct="">
          {route.legs.map(({ solid, state }, i) => {
            const body = cut(solid, clip);
            if (!body) return null;
            const ink = tone(state) ? `var(--${tone(state)})` : "var(--viz-1)";
            return (
              <g key={i} stroke={ink}>
                <Body
                  projection={projectionNow}
                  s={body}
                  detail
                  paint={`color-mix(in srgb,${ink} 56%,var(--page))`}
                />
              </g>
            );
          })}
        </g>
        <g stroke="var(--caution)" strokeWidth="1" fill="none">
          {cells.map((v, i) => (
            <path key={i} d={wire(p, v)} opacity=".65" />
          ))}
          {wires.map((v, i) => (
            <path key={i} d={wire(p, v)} stroke="var(--ink)" strokeDasharray="6 4" />
          ))}
          {cutApplied && (
            <path
              d={wire(p, box("Section", clip.left, 0, clip.bottom, clip.right, 16, clip.top))}
              stroke="var(--ink-mute)"
              strokeDasharray="8 5"
            />
          )}
          {!quiet && witness && s.state !== "CLEAR" && (
            <path
              data-witness={s.state}
              d={wire(p, witness)}
              stroke={`var(--${tone(s.state)})`}
              strokeWidth="2"
            />
          )}
        </g>
        {section !== undefined && (
          <path
            d={
              path(p, [
                [section, 0, 0],
                [section, 16, 0],
                [section, 16, 14],
                [section, 0, 14],
              ]) + "Z"
            }
            stroke="var(--viz-2)"
            strokeWidth="2"
            fill="var(--viz-2)"
            fillOpacity=".15"
          />
        )}
        {marks.map(({ at, text, offset = [28, -46] }, i) => {
          if (at[0] < clip.left || at[0] > clip.right || at[2] > clip.top || at[2] < clip.bottom)
            return null;
          const [x, y] = p(at),
            margin = Math.min(width / 2, text.length * 7.5 + 24),
            tx = clamp(
              x + offset[0],
              offset[0] < 0 ? margin : 0,
              offset[0] < 0 ? width : width - margin,
            ),
            ty = clamp(y + offset[1], 14, height - 14);
          return (
            <g key={i} pointerEvents="none">
              <path
                d={`M${x},${y}L${tx},${ty}h${Math.sign(offset[0]) * 15}`}
                stroke="var(--ink)"
                fill="none"
              />
              <circle cx={x} cy={y} r={3} fill="var(--ink)" />
              <text
                className="as-tag"
                textAnchor={offset[0] < 0 ? "end" : "start"}
                x={tx + (offset[0] < 0 ? -19 : 19)}
                y={ty + 4}
              >
                {text}
              </text>
            </g>
          );
        })}
      </svg>
      {handles.map(({ label, at, onMove, select }) => {
        const [x, y] = p(at);
        return (
          <button
            type="button"
            key={label}
            data-handle={label}
            aria-label={label + " · use arrow keys to move"}
            style={{ left: x, top: y }}
            onClick={select}
            onKeyDown={(e) => {
              if (!e.key.startsWith("Arrow")) return;
              e.preventDefault();
              e.stopPropagation();
              const dx = e.key === "ArrowLeft" ? -0.25 : e.key === "ArrowRight" ? 0.25 : 0;
              const dy = e.key === "ArrowUp" ? 0.25 : e.key === "ArrowDown" ? -0.25 : 0;
              const z = lift || e.altKey || camera.elev < 8;
              onMove([at[0] + dx, at[1] + (z ? 0 : dy), at[2] + (z ? dy : 0)]);
            }}
          >
            <span>{label}</span>
          </button>
        );
      })}
      {!quiet && (
        <div className="as-scale">
          <span style={{ width: scale * px }} />
          {scale} ft
        </div>
      )}
    </div>
  );
}
