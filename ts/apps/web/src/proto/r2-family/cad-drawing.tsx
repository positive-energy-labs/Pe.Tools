/**
 * Drafting-grade CAD orthographic Plan + Supply/Side Elevation drawing for `/proto-r2-family`.
 * Fuses Fable B's crisp architectural/engineering linework (0.5px pixel-snapped lines, provenance-
 * styled dimension ticks, red-dashed dangling OA connectors, submittal-lettered Proof Sheet Trace)
 * with Neon D's causal clickable physical parts (clicking Cabinet, Supply Duct, Mixing Box,
 * Power, Drain, Clearances, or CAP Discharge Hinge slices the right-hand inspector live).
 */
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import {
  CAP_DISCHARGE_OPTIONS,
  connectorName,
  evaluate,
  gateOfPlane,
  isCapSpec,
  isHcbSpec,
  num,
  type Env,
} from "./model";
import { KIND_LABEL, type Evidence } from "./provenance";

function useMeasure() {
  const ref = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 560, h: 280 });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const update = () =>
      setSize({ w: Math.max(220, el.clientWidth), h: Math.max(150, el.clientHeight) });
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, size] as const;
}

type Pt = readonly [number, number];

interface DimSpec {
  readonly param: string;
  readonly a: Pt;
  readonly b: Pt;
  readonly off: number;
  readonly overrideLetter?: string;
}

interface Shape {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly cls: "cab" | "open" | "clear" | "acc";
  readonly sliceId: string;
  readonly label?: string;
  readonly ghost?: boolean;
}

interface Port {
  readonly id: string;
  readonly at: Pt;
  readonly dir: Pt;
}

function readDim(env: Env, candidates: readonly string[], fallback: number): number {
  for (const name of candidates) {
    if (name in env.spec.parameters) {
      const v = num(evaluate(env, name));
      if (v > 0.1) return v;
    }
  }
  return fallback;
}

function computeLayout(env: Env, view: "plan" | "front") {
  const n = (p: string, fallback = 0) => {
    if (!(p in env.spec.parameters)) return fallback;
    const v = num(evaluate(env, p));
    return v > 0 ? v : fallback;
  };
  const shapes: Shape[] = [];
  const dims: DimSpec[] = [];
  const ports: Port[] = [];

  if (isHcbSpec(env.spec)) {
    const L = n("PE_G_Dim_Length1", 60.6);
    const W = n("PE_G_Dim_Width1", 59.3);
    const H = n("PE_G_Dim_Height1", 34.0);
    const mixing = !!evaluate(env, "Mixing Box");

    if (view === "front") {
      const k = n("Supply Opening Side Offset", 22.4);
      const top = n("Supply Opening Top Offset", 8.0);
      const m = n("Supply Opening Width", 13.4);
      const j = n("Supply Opening Height", 16.3);
      const cbx = n("Control Box Side Offset", 0);
      const cby = n("Control Box Top Offset", 4.2);
      const cbw = n("Control Box Width", 8.5);
      const cbh = n("Control Box Height", 12.5);
      const bottom = n("Clearance Bottom Depth", 12);

      shapes.push(
        {
          cls: "clear",
          sliceId: "clearances",
          x: 0,
          y: H,
          w: W,
          h: bottom,
          label: "trap clearance",
        },
        { cls: "cab", sliceId: "cabinet", x: 0, y: 0, w: W, h: H },
        { cls: "open", sliceId: "duct-supplyair", x: k, y: top, w: m, h: j, label: "supply" },
        {
          cls: "acc",
          sliceId: "electrical-powerbalanced",
          x: cbx,
          y: cby,
          w: cbw,
          h: cbh,
          label: "controls",
        },
      );
      dims.push(
        { param: "PE_G_Dim_Width1", a: [0, H + bottom], b: [W, H + bottom], off: 22 },
        { param: "PE_G_Dim_Height1", a: [W, 0], b: [W, H], off: 26 },
        { param: "Supply Opening Width", a: [k, top + j], b: [k + m, top + j], off: 13 },
        { param: "Supply Opening Height", a: [k + m, top], b: [k + m, top + j], off: 16 },
        { param: "Supply Opening Top Offset", a: [k + m / 2, 0], b: [k + m / 2, top], off: 0 },
        { param: "Supply Opening Side Offset", a: [0, H], b: [k, H], off: -11 },
        { param: "Control Box Top Offset", a: [cbx + cbw / 2, 0], b: [cbx + cbw / 2, cby], off: 0 },
        { param: "Control Box Height", a: [0, cby], b: [0, cby + cbh], off: -22 },
        { param: "Control Box Width", a: [cbx, cby + cbh], b: [cbx + cbw, cby + cbh], off: 11 },
        { param: "Clearance Bottom Depth", a: [0, H], b: [0, H + bottom], off: -22 },
      );
      ports.push(
        { id: "duct-supplyair", at: [k + m / 2, top + j / 2], dir: [0, 0] },
        { id: "electrical-powerbalanced", at: [cbx + cbw / 2, cby + cbh / 2], dir: [0, 0] },
        { id: "pipe-drain", at: [0, H - n("Drain Elevation", 3)], dir: [-1, 0] },
      );
      return { shapes, dims, ports, centerY: H / 2 };
    }

    // HCB Plan view (airflow left -> right)
    const k = n("Supply Opening Side Offset", 22.4);
    const m = n("Supply Opening Width", 13.4);
    const cbx = n("Control Box Side Offset", 0);
    const cbw = n("Control Box Width", 8.5);
    const cbd = n("Control Box Depth", 5.3);
    const mbl = n("Mixing Box Length", 31);
    const mbw = n("Mixing Box Width", 37);
    const side = n("Clearance Side Depth", 36);
    const ew = n("Clearance Electrical Width", 11);
    const ed = n("Clearance Electrical Depth", 41);
    const face = mixing ? -mbl : 0;

    shapes.push(
      { cls: "clear", sliceId: "clearances", x: 0, y: W, w: L, h: side, label: "service clr" },
      { cls: "clear", sliceId: "clearances", x: 0, y: -side, w: L, h: side, label: "service clr" },
      { cls: "clear", sliceId: "clearances", x: L, y: W - ew, w: ed, h: ew, label: "elec clr" },
      { cls: "cab", sliceId: "cabinet", x: 0, y: 0, w: L, h: W, label: "cabinet" },
      {
        cls: "acc",
        sliceId: "mixing-box",
        x: -mbl,
        y: (W - mbw) / 2,
        w: mbl,
        h: mbw,
        label: "mixing box",
        ghost: !mixing,
      },
      { cls: "open", sliceId: "duct-supplyair", x: L, y: W - k - m, w: 2.2, h: m },
      { cls: "acc", sliceId: "electrical-powerbalanced", x: L, y: W - cbx - cbw, w: cbd, h: cbw },
    );
    dims.push(
      { param: "PE_G_Dim_Length1", a: [0, 0], b: [L, 0], off: -12 },
      { param: "PE_G_Dim_Width1", a: [-mbl, 0], b: [-mbl, W], off: -28 },
      { param: "Clearance Side Depth", a: [L * 0.22, W], b: [L * 0.22, W + side], off: 0 },
      { param: "Clearance Electrical Depth", a: [L, W], b: [L + ed, W], off: 13 },
      { param: "Clearance Electrical Width", a: [L + ed, W - ew], b: [L + ed, W], off: 16 },
      {
        param: "Drain Offset From Return",
        a: [0, W],
        b: [n("Drain Offset From Return", 12), W],
        off: 13,
      },
    );
    if (mixing) {
      dims.push({
        param: "Mixing Box Length",
        a: [-mbl, (W - mbw) / 2],
        b: [0, (W - mbw) / 2],
        off: -12,
      });
    }
    const oaPrimary = evaluate(env, "Mixing Box OA Top")
      ? "duct-outsideair-top"
      : "duct-outsideair-bottom";
    const oaSecondary =
      oaPrimary === "duct-outsideair-top" ? "duct-outsideair-bottom" : "duct-outsideair-top";
    ports.push(
      { id: "duct-returnair", at: [face, W / 2], dir: [1, 0] },
      { id: "duct-supplyair", at: [L + 2.2, W - k - m / 2], dir: [1, 0] },
      { id: "electrical-powerbalanced", at: [L + cbd, W - cbx - cbw / 2], dir: [0, 0] },
      { id: "pipe-drain", at: [n("Drain Offset From Return", 12), W], dir: [0, 1] },
      { id: oaPrimary, at: [-mbl / 2, W / 2 - 7], dir: [0, 0] },
      { id: oaSecondary, at: [-mbl / 2, W / 2 + 7], dir: [0, 0] },
    );
    return { shapes, dims, ports, centerY: W / 2 };
  }

  if (isCapSpec(env.spec)) {
    const L = n("PE_G_Dim_Length1", 72);
    const W = n("PE_G_Dim_Width1", 42);
    const H = n("PE_G_Dim_Height1", 28);
    const coilL = n("Coil Section Length", L * 0.45);
    const blowerL = Math.max(10, L - coilL);
    const supW = n("Supply Opening Width", 18);
    const supH = n("Supply Opening Height", 14);
    const clrPipe = n("Clearance Piping Side Depth", W);
    const clrOpp = n("Clearance Opposite Side Depth", 24);
    const optCode = num(evaluate(env, "Discharge Option")) || env.discharge;
    const opt = CAP_DISCHARGE_OPTIONS.find((d) => d.code === optCode) ?? CAP_DISCHARGE_OPTIONS[2]!;

    if (view === "front") {
      // Side/Elevation view showing Coil + Blower + interactive Discharge Hinge K–P!
      shapes.push(
        { cls: "cab", sliceId: "cabinet", x: 0, y: 0, w: coilL, h: H, label: "coil" },
        { cls: "cab", sliceId: "cabinet", x: coilL, y: 0, w: blowerL, h: H, label: "blower" },
      );
      const collar = 6;
      const nozzle =
        opt.code === 1
          ? { x: coilL + blowerL * 0.12, y: -collar, w: supW * 0.75, h: collar, dir: [0, -1] as Pt }
          : opt.code === 2
            ? {
                x: coilL + blowerL * 0.55,
                y: -collar,
                w: supW * 0.75,
                h: collar,
                dir: [0, -1] as Pt,
              }
            : opt.code === 3
              ? { x: L, y: 3, w: collar, h: supH * 0.8, dir: [1, 0] as Pt }
              : opt.code === 4
                ? {
                    x: L,
                    y: Math.max(2, H - supH * 0.8 - 3),
                    w: collar,
                    h: supH * 0.8,
                    dir: [1, 0] as Pt,
                  }
                : opt.code === 5
                  ? {
                      x: coilL + blowerL * 0.55,
                      y: H,
                      w: supW * 0.75,
                      h: collar,
                      dir: [0, 1] as Pt,
                    }
                  : {
                      x: coilL + blowerL * 0.12,
                      y: H,
                      w: supW * 0.75,
                      h: collar,
                      dir: [0, 1] as Pt,
                    };

      shapes.push({
        cls: "open",
        sliceId: "duct-supplyair",
        x: nozzle.x,
        y: nozzle.y,
        w: nozzle.w,
        h: nozzle.h,
        label: `disch ${opt.letter}`,
      });
      dims.push(
        { param: "PE_G_Dim_Length1", a: [0, H], b: [L, H], off: 22 },
        { param: "PE_G_Dim_Height1", a: [0, 0], b: [0, H], off: -24 },
        { param: "Coil Section Length", a: [0, 0], b: [coilL, 0], off: -14 },
        { param: "Blower Section Length", a: [coilL, 0], b: [L, 0], off: -14 },
      );
      ports.push(
        { id: "duct-returnair", at: [0, H / 2], dir: [1, 0] },
        {
          id: "duct-supplyair",
          at: [nozzle.x + nozzle.w / 2, nozzle.y + nozzle.h / 2],
          dir: nozzle.dir,
        },
        { id: "pipe-drain-primary", at: [coilL * 0.45, H], dir: [0, 1] },
        { id: "electrical-powerbalanced", at: [coilL + blowerL * 0.3, H * 0.25], dir: [0, 0] },
      );
      return { shapes, dims, ports, centerY: H / 2 };
    }

    // CAP Plan view
    shapes.push(
      {
        cls: "clear",
        sliceId: "clearances",
        x: 0,
        y: W,
        w: L,
        h: clrPipe,
        label: "piping clr (1×W)",
      },
      {
        cls: "clear",
        sliceId: "clearances",
        x: 0,
        y: -clrOpp,
        w: L,
        h: clrOpp,
        label: "opp clr (24in)",
      },
      { cls: "cab", sliceId: "cabinet", x: 0, y: 0, w: coilL, h: W, label: "coil" },
      {
        cls: "cab",
        sliceId: "cabinet",
        x: coilL,
        y: 0,
        w: blowerL,
        h: W,
        label: `blower · ${opt.letter}`,
      },
      {
        cls: "open",
        sliceId: "duct-supplyair",
        x:
          opt.code === 3 || opt.code === 4
            ? L
            : coilL + blowerL * (opt.code === 1 || opt.code === 6 ? 0.15 : 0.55),
        y: (W - supW) / 2,
        w: opt.code === 3 || opt.code === 4 ? 3.5 : supH,
        h: supW,
      },
    );
    dims.push(
      { param: "PE_G_Dim_Length1", a: [0, 0], b: [L, 0], off: -12 },
      { param: "PE_G_Dim_Width1", a: [0, 0], b: [0, W], off: -24 },
      {
        param: "Clearance Piping Side Depth",
        a: [L * 0.28, W],
        b: [L * 0.28, W + clrPipe],
        off: 0,
      },
      { param: "Supply Opening Width", a: [L, (W - supW) / 2], b: [L, (W + supW) / 2], off: 18 },
    );
    ports.push(
      { id: "duct-returnair", at: [0, W / 2], dir: [1, 0] },
      { id: "duct-supplyair", at: [L + 3.5, W / 2], dir: [1, 0] },
      { id: "pipe-chw-supply", at: [coilL * 0.35, W], dir: [0, 1] },
      { id: "pipe-chw-return", at: [coilL * 0.65, W], dir: [0, 1] },
      { id: "pipe-drain-primary", at: [coilL * 0.85, W], dir: [0, 1] },
      { id: "electrical-powerbalanced", at: [L * 0.5, W], dir: [0, 0] },
    );
    return { shapes, dims, ports, centerY: W / 2 };
  }

  // Generic live-captured Revit family layout: reads real dimensions, connectors, clearances!
  const L = readDim(
    env,
    ["PE_G_Dim_Length1", "Length", "Depth", "Unit Length", "Cabinet Length"],
    48,
  );
  const W = readDim(env, ["PE_G_Dim_Width1", "Width", "Unit Width", "Cabinet Width"], 36);
  const H = readDim(env, ["PE_G_Dim_Height1", "Height", "Unit Height", "Cabinet Height"], 24);
  const lengthParam = ["PE_G_Dim_Length1", "Length", "Depth", "Unit Length"].find(
    (k) => k in env.spec.parameters,
  );
  const widthParam = ["PE_G_Dim_Width1", "Width", "Unit Width"].find(
    (k) => k in env.spec.parameters,
  );
  const heightParam = ["PE_G_Dim_Height1", "Height", "Unit Height"].find(
    (k) => k in env.spec.parameters,
  );

  const [a, b] = view === "plan" ? [L, W] : [W, H];
  if (view === "plan" && Object.keys(env.spec.nested).length > 0) {
    const clr = readDim(
      env,
      ["Clearance Side Depth", "Clearance Piping Side Depth", "Service Clearance"],
      24,
    );
    shapes.push({
      cls: "clear",
      sliceId: "clearances",
      x: 0,
      y: b,
      w: a,
      h: Math.min(clr, b * 0.85),
      label: "clearance",
    });
  }
  shapes.push({
    cls: "cab",
    sliceId: "cabinet",
    x: 0,
    y: 0,
    w: a,
    h: b,
    label: env.spec.family.name.slice(0, 26),
  });

  const horizParam = view === "plan" ? lengthParam : widthParam;
  const vertParam = view === "plan" ? widthParam : heightParam;
  if (horizParam) dims.push({ param: horizParam, a: [0, b], b: [a, b], off: 20 });
  if (vertParam) dims.push({ param: vertParam, a: [0, 0], b: [0, b], off: -24 });

  // Distribute real captured connectors around the perimeter by domain/flow
  const connEntries = Object.entries(env.spec.connectors);
  connEntries.forEach(([id, c], idx) => {
    const frac = (idx + 1) / (connEntries.length + 1);
    if (c.domain === "Electrical") {
      ports.push({ id, at: [a * 0.72, b], dir: [0, 0] });
    } else if (c.flowDirection === "Out" || /supply/i.test(id)) {
      ports.push({ id, at: [a, b * Math.min(0.85, Math.max(0.15, frac))], dir: [1, 0] });
    } else if (c.flowDirection === "In" || /return/i.test(id)) {
      ports.push({ id, at: [0, b * Math.min(0.85, Math.max(0.15, frac))], dir: [1, 0] });
    } else {
      ports.push({ id, at: [a * frac, b], dir: [0, 1] });
    }
  });

  return { shapes, dims, ports, centerY: b / 2 };
}

export function CadDrawing({
  env,
  view,
  activeSliceId,
  selParam,
  selConnector,
  evidence,
  text,
  onPartSelect,
  onParam,
  onConnector,
  caption,
  isLive,
}: {
  readonly env: Env;
  readonly view: "plan" | "front";
  readonly activeSliceId?: string | null;
  readonly selParam?: string | null;
  readonly selConnector?: string | null;
  readonly evidence: (param: string) => Evidence;
  readonly text: (param: string) => string;
  readonly onPartSelect?: (sliceId: string) => void;
  readonly onParam?: (param: string) => void;
  readonly onConnector?: (id: string) => void;
  readonly caption?: ReactNode;
  readonly isLive?: boolean;
}) {
  const [ref, size] = useMeasure();
  const { shapes, dims, ports, centerY } = computeLayout(env, view);
  const xs = shapes.flatMap((s) => [s.x, s.x + s.w]);
  const ys = shapes.flatMap((s) => [s.y, s.y + s.h]);
  const minX = xs.length ? Math.min(...xs) : 0;
  const maxX = xs.length ? Math.max(...xs) : 48;
  const minY = ys.length ? Math.min(...ys) : 0;
  const maxY = ys.length ? Math.max(...ys) : 36;
  const spanX = Math.max(1, maxX - minX);
  const spanY = Math.max(1, maxY - minY);
  const pad = 44;
  const k = Math.min((size.w - 2 * pad) / spanX, (size.h - 2 * pad) / spanY);
  const ox = (size.w - spanX * k) / 2 - minX * k;
  const oy = (size.h - spanY * k) / 2 - minY * k;
  const X = (x: number) => Math.round(ox + x * k) + 0.5;
  const Y = (y: number) => Math.round(oy + y * k) + 0.5;
  const markerId = `r2f-arrow-${view}`;

  return (
    <div ref={ref} className="r2f-drawing">
      <svg width={size.w} height={size.h} role="img" aria-label={`${view} drawing of ${env.type}`}>
        <defs>
          <marker
            id={markerId}
            viewBox="0 0 6 6"
            refX="5"
            refY="3"
            markerWidth="5"
            markerHeight="5"
            orient="auto"
          >
            <path d="M0 0L6 3L0 6z" className="r2f-arrowhead" />
          </marker>
        </defs>

        {/* Datum centerline */}
        <line
          x1={Math.max(10, X(minX) - 18)}
          y1={Y(centerY)}
          x2={Math.min(size.w - 10, X(maxX) + 18)}
          y2={Y(centerY)}
          className="r2f-centerline"
        />

        {/* Clickable physical parts */}
        {shapes.map((s, i) =>
          s.w <= 0 || s.h <= 0 ? null : (
            <g
              key={`${s.sliceId}-${i}`}
              data-shape={s.cls}
              data-ghost={s.ghost || undefined}
              data-active={activeSliceId === s.sliceId || undefined}
              role="button"
              tabIndex={0}
              aria-label={`Slice ${s.label ?? s.sliceId}`}
              onClick={() => onPartSelect?.(s.sliceId)}
              onKeyDown={(ev) => ev.key === "Enter" && onPartSelect?.(s.sliceId)}
            >
              <rect
                x={X(s.x)}
                y={Y(s.y)}
                width={Math.max(1, s.w * k)}
                height={Math.max(1, s.h * k)}
              />
              {s.label && s.w * k > 48 && s.h * k > 15 && (
                <text
                  x={X(s.x) + 4}
                  y={s.cls === "clear" ? Y(s.y + s.h) - 5 : Y(s.y) + 12}
                  className="r2f-shape-label"
                >
                  {s.label}
                  {s.ghost ? " (off)" : ""}
                </text>
              )}
            </g>
          ),
        )}

        {/* Provenance-styled dimensions */}
        {dims.map((d) => {
          const e = evidence(d.param);
          const horizontal = d.a[1] === d.b[1];
          const [ax, ay, bx, by] = horizontal
            ? [X(d.a[0]), Y(d.a[1]) + d.off, X(d.b[0]), Y(d.b[1]) + d.off]
            : [X(d.a[0]) + d.off, Y(d.a[1]), X(d.b[0]) + d.off, Y(d.b[1])];
          const [mx, my] = [(ax + bx) / 2, (ay + by) / 2];
          const valNum = parseFloat(text(d.param));
          const valStr = Number.isFinite(valNum) ? String(valNum) : text(d.param) || "—";
          const letterPrefix = d.overrideLetter ?? e.letter;
          const label = `${letterPrefix ? `${letterPrefix} ` : ""}${valStr}`;
          const tw = label.length * 6.5 + 8;
          const [tx, ty] = horizontal
            ? [mx, my + (d.off < 0 ? -5 : 13)]
            : [mx + (d.off < 0 ? -tw / 2 - 4 : tw / 2 + 4), my + 4];
          return (
            <g
              key={d.param}
              className="r2f-dim"
              data-kind={e.kind}
              data-off={e.agrees === false || undefined}
              data-sel={selParam === d.param || undefined}
              role="button"
              tabIndex={0}
              aria-label={`${d.param} ${text(d.param)}, ${KIND_LABEL[e.kind]}`}
              onClick={() => onParam?.(d.param)}
              onKeyDown={(ev) => ev.key === "Enter" && onParam?.(d.param)}
            >
              <rect x={tx - tw / 2} y={ty - 11} width={tw} height={15} className="r2f-dim-plate" />
              <line x1={ax} y1={ay} x2={bx} y2={by} />
              {horizontal ? (
                <path d={`M${ax} ${ay - 4}v8M${bx} ${by - 4}v8`} />
              ) : (
                <path d={`M${ax - 4} ${ay}h8M${bx - 4} ${by}h8`} />
              )}
              <text x={tx} y={ty} textAnchor="middle">
                {label}
              </text>
            </g>
          );
        })}

        {/* MEP connector ports (red dashed when dangling!) */}
        {ports.map((port) => {
          const c = env.spec.connectors[port.id];
          if (!c) return null;
          const gate = gateOfPlane(env.spec, c.on);
          const dangling = !!gate && !evaluate(env, gate);
          const [cx, cy] = [X(port.at[0]) + port.dir[0] * 9, Y(port.at[1]) + port.dir[1] * 9];
          const out = c.flowDirection === "Out" ? 1 : -1;
          return (
            <g
              key={port.id}
              className="r2f-port"
              data-domain={c.domain}
              data-dangling={dangling || undefined}
              data-sel={selConnector === port.id || activeSliceId === port.id || undefined}
              role="button"
              tabIndex={0}
              aria-label={`${connectorName(port.id, c)} connector${dangling ? ", dangling" : ""}`}
              onClick={() => {
                onConnector?.(port.id);
                onPartSelect?.(port.id);
              }}
              onKeyDown={(ev) => {
                if (ev.key === "Enter") {
                  onConnector?.(port.id);
                  onPartSelect?.(port.id);
                }
              }}
            >
              <circle cx={cx} cy={cy} r={7} />
              {c.domain === "Electrical" ? (
                <path d={`M${cx - 2} ${cy - 4}l3 3h-4l3 4`} />
              ) : port.dir[0] || port.dir[1] ? (
                <path
                  d={`M${cx - port.dir[0] * 4 * out} ${cy - port.dir[1] * 4 * out}L${cx + port.dir[0] * 4 * out} ${cy + port.dir[1] * 4 * out}`}
                  markerEnd={`url(#${markerId})`}
                />
              ) : (
                <circle cx={cx} cy={cy} r={2.2} className="r2f-port-dot" />
              )}
            </g>
          );
        })}
      </svg>

      <p className="pointer-events-none absolute inset-x-2 bottom-1 flex justify-between text-small text-ink-2">
        <span className="caps">
          {view === "plan"
            ? "plan · airflow →"
            : isCapSpec(env.spec)
              ? "side elevation · discharge hinge"
              : "supply face"}
        </span>
        <span>
          {caption ??
            (isLive
              ? "schematic from live Revit capture"
              : "drawn from spec · click any part to slice")}
        </span>
      </p>
    </div>
  );
}
