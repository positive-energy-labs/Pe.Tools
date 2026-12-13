/** Faces every variant shares: the provenance mark, the cut-sheet page, and the drawn family. */
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Chip } from "@pe/ui/write";
import { HCB, connectorName, evaluate, gateOfPlane, num, type Env } from "./model";
import {
  PAGE_IMAGE,
  PAGE_TITLE,
  SUBMITTAL,
  blocksOf,
  type Evidence,
  type EvidenceKind,
  type Region,
} from "./provenance";

export const KIND_WORD: Readonly<Record<EvidenceKind, string>> = {
  cited: "cited",
  estimated: "estimated",
  derived: "derived",
  formula: "formula",
  ungrounded: "no source",
  firm: "firm",
};

/** The one provenance mark: solid = printed on the sheet, dashed = estimated, `?` = no source. */
export function ProvMark({ e, quiet }: { e: Evidence; quiet?: boolean }) {
  const off = e.kind === "cited" && e.agrees === false;
  const tone = off ? "alarm" : e.kind === "ungrounded" ? "caution" : undefined;
  return (
    <span className={quiet ? "pf-mark text-ink-2" : "pf-mark"} data-prov={e.kind}>
      <Chip tone={tone} dashed={e.kind === "estimated"} hint={e.basis}>
        {e.mark}
        {off ? " ≠" : ""}
      </Chip>
    </span>
  );
}

/** A key of marks plus words (I6): no sentences. */
export const ProvKey = () => (
  <span className="flex flex-wrap items-center gap-x-3 gap-y-1 text-ink-2">
    {(
      [
        ["p.6 J", "printed", false, undefined],
        ["est", "estimated", true, undefined],
        ["ƒ", "formula", false, undefined],
        ["?", "no source", false, "caution"],
        ["p.6 J ≠", "sheet differs", false, "alarm"],
      ] as const
    ).map(([mark, word, dashed, tone]) => (
      <span key={word} className="inline-flex items-center gap-1">
        <Chip dashed={dashed} tone={tone}>
          {mark}
        </Chip>
        {word}
      </span>
    ))}
  </span>
);

export interface SheetMark {
  readonly id: string;
  readonly region: Region;
  readonly label?: string;
}
const pct = (r: Region) => {
  const p = SUBMITTAL.pages.find((x) => x.page === r.page)!;
  return {
    left: `${(r.x / p.width) * 100}%`,
    top: `${(r.y / p.height) * 100}%`,
    width: `${(r.w / p.width) * 100}%`,
    height: `${(r.h / p.height) * 100}%`,
  };
};

/**
 * One cut-sheet page. With a render: the image under region boxes (a spotlit region dims the
 * rest). Without: LlamaParse's text for the page, said plainly to be text only.
 */
export function CutSheet(p: {
  page: number;
  marks?: readonly SheetMark[];
  spot?: readonly Region[];
  /** Regions the pointer reaches from elsewhere (a hovered ledger row). */
  reach?: readonly Region[];
  hot?: string | null;
  onPick?: (id: string) => void;
  onReach?: (id: string | null) => void;
  /** Changes when the person asks to be taken to the spotlit region (a named move). */
  jump?: number;
}) {
  const image = PAGE_IMAGE[p.page];
  const spot = p.spot?.filter((r) => r.page === p.page) ?? [];
  const first = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (p.jump) first.current?.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [p.jump]);
  if (!image)
    return (
      <div className="grid gap-2 p-gutter">
        <p className="text-ink-2">
          <span className="caps">p.{p.page} text only</span> · no page render in this fixture
        </p>
        {blocksOf(p.page)
          .filter((b) => b.kind !== "footer")
          .map((b) => (
            <pre key={b.id} className="pf-sheet-text font-mono whitespace-pre text-ink-2">
              {b.md}
            </pre>
          ))}
      </div>
    );
  return (
    <div className="pf-sheet" data-spot={spot.length ? "" : undefined}>
      <img src={image} alt={`Cut sheet page ${p.page}: ${PAGE_TITLE[p.page]}`} draggable={false} />
      {p.marks?.map((m) => (
        <button
          key={m.id}
          type="button"
          aria-label={m.label ?? m.id}
          data-source={m.region.source}
          data-hot={p.hot === m.id || undefined}
          className="pf-region"
          style={pct(m.region)}
          onClick={() => p.onPick?.(m.id)}
          onPointerEnter={() => p.onReach?.(m.id)}
          onPointerLeave={() => p.onReach?.(null)}
        />
      ))}
      {p.reach
        ?.filter((r) => r.page === p.page)
        .map((r, i) => (
          <span key={i} className="pf-reach" style={pct(r)} />
        ))}
      {spot.map((r, i) => (
        <span
          key={`${r.x}:${r.y}`}
          ref={i === 0 ? first : undefined}
          className="pf-spot"
          data-source={r.source}
          style={pct(r)}
        />
      ))}
    </div>
  );
}

function useSize() {
  const ref = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 600, h: 360 });
  useLayoutEffect(() => {
    const el = ref.current!;
    const ro = new ResizeObserver(() =>
      setSize({ w: Math.max(200, el.clientWidth), h: Math.max(160, el.clientHeight) }),
    );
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
  /** Offset of the dimension line from the measured edge, in screen px (sign picks the side). */
  readonly off: number;
}
interface Box {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}
interface Shape extends Box {
  readonly cls: "cab" | "open" | "clear" | "acc";
  readonly label?: string;
  readonly ghost?: boolean;
}
interface Port {
  readonly id: string;
  readonly at: Pt;
  readonly dir: Pt;
}

/** The HCB family as inches on a sheet: shapes, dimensions and connector ports for one view. */
function layout(env: Env, view: "plan" | "front") {
  const n = (p: string) => num(evaluate(env, p));
  const [L, W, H] = [n("PE_G_Dim_Length1"), n("PE_G_Dim_Width1"), n("PE_G_Dim_Height1")];
  const shapes: Shape[] = [];
  const dims: DimSpec[] = [];
  const ports: Port[] = [];
  const mixing = !!evaluate(env, "Mixing Box");
  if (env.spec.family.name !== HCB.family.name) {
    const [a, b] = view === "plan" ? [L, W] : [W, H];
    shapes.push({ cls: "cab", x: 0, y: 0, w: a, h: b });
    dims.push(
      {
        param: view === "plan" ? "PE_G_Dim_Length1" : "PE_G_Dim_Width1",
        a: [0, b],
        b: [a, b],
        off: 22,
      },
      {
        param: view === "plan" ? "PE_G_Dim_Width1" : "PE_G_Dim_Height1",
        a: [0, 0],
        b: [0, b],
        off: -22,
      },
    );
    return { shapes, dims, ports };
  }
  if (view === "front") {
    const [k, top, m, j] = [
      n("Supply Opening Side Offset"),
      n("Supply Opening Top Offset"),
      n("Supply Opening Width"),
      n("Supply Opening Height"),
    ];
    const [cbx, cby, cbw, cbh] = [
      n("Control Box Side Offset"),
      n("Control Box Top Offset"),
      n("Control Box Width"),
      n("Control Box Height"),
    ];
    const bottom = n("Clearance Bottom Depth");
    shapes.push(
      { cls: "clear", x: 0, y: H, w: W, h: bottom, label: "trap clearance" },
      { cls: "cab", x: 0, y: 0, w: W, h: H },
      { cls: "open", x: k, y: top, w: m, h: j, label: "supply" },
      { cls: "acc", x: cbx, y: cby, w: cbw, h: cbh, label: "controls" },
    );
    dims.push(
      { param: "PE_G_Dim_Width1", a: [0, H + bottom], b: [W, H + bottom], off: 26 },
      { param: "PE_G_Dim_Height1", a: [W, 0], b: [W, H], off: 30 },
      { param: "Supply Opening Width", a: [k, top + j], b: [k + m, top + j], off: 14 },
      { param: "Supply Opening Height", a: [k + m, top], b: [k + m, top + j], off: 16 },
      { param: "Supply Opening Top Offset", a: [k + m / 2, 0], b: [k + m / 2, top], off: 0 },
      { param: "Supply Opening Side Offset", a: [0, H], b: [k, H], off: -12 },
      { param: "Control Box Top Offset", a: [cbx + cbw / 2, 0], b: [cbx + cbw / 2, cby], off: 0 },
      { param: "Control Box Height", a: [0, cby], b: [0, cby + cbh], off: -22 },
      { param: "Control Box Width", a: [cbx, cby + cbh], b: [cbx + cbw, cby + cbh], off: 12 },
      { param: "Clearance Bottom Depth", a: [0, H], b: [0, H + bottom], off: -22 },
    );
    ports.push(
      { id: "duct-supplyair", at: [k + m / 2, top + j / 2], dir: [0, 0] },
      { id: "electrical-powerbalanced", at: [cbx + cbw / 2, cby + cbh / 2], dir: [0, 0] },
      { id: "pipe-drain", at: [0, H - n("Drain Elevation")], dir: [-1, 0] },
    );
    return { shapes, dims, ports };
  }
  // Plan: airflow left → right, the controls side (Unit Left) along the bottom edge.
  const [k, m] = [n("Supply Opening Side Offset"), n("Supply Opening Width")];
  const [cbx, cbw, cbd] = [
    n("Control Box Side Offset"),
    n("Control Box Width"),
    n("Control Box Depth"),
  ];
  const [mbl, mbw] = [n("Mixing Box Length"), n("Mixing Box Width")];
  const side = n("Clearance Side Depth");
  const [ew, ed] = [n("Clearance Electrical Width"), n("Clearance Electrical Depth")];
  const rcw = n("Return Connection Width");
  const face = mixing ? -mbl : 0;
  shapes.push(
    { cls: "clear", x: 0, y: W, w: L, h: side, label: "service" },
    { cls: "clear", x: 0, y: -side, w: L, h: side, label: "service" },
    { cls: "clear", x: L, y: W - ew, w: ed, h: ew, label: "electrical" },
    { cls: "cab", x: 0, y: 0, w: L, h: W },
    { cls: "acc", x: -mbl, y: (W - mbw) / 2, w: mbl, h: mbw, label: "mixing box", ghost: !mixing },
    { cls: "open", x: L, y: W - k - m, w: 1.6, h: m },
    { cls: "acc", x: L, y: W - cbx - cbw, w: cbd, h: cbw },
  );
  dims.push(
    { param: "PE_G_Dim_Length1", a: [0, 0], b: [L, 0], off: -12 },
    { param: "PE_G_Dim_Width1", a: [-mbl, 0], b: [-mbl, W], off: -30 },
    { param: "Clearance Side Depth", a: [L * 0.2, W], b: [L * 0.2, W + side], off: 0 },
    { param: "Clearance Electrical Depth", a: [L, W], b: [L + ed, W], off: 14 },
    { param: "Clearance Electrical Width", a: [L + ed, W - ew], b: [L + ed, W], off: 16 },
    {
      param: "Drain Offset From Return",
      a: [0, W],
      b: [n("Drain Offset From Return"), W],
      off: 14,
    },
  );
  if (mixing)
    dims.push({
      param: "Mixing Box Length",
      a: [-mbl, (W - mbw) / 2],
      b: [0, (W - mbw) / 2],
      off: -12,
    });
  const oa = evaluate(env, "Mixing Box OA Top") ? "duct-outsideair-top" : "duct-outsideair-bottom";
  ports.push(
    { id: "duct-returnair", at: [face, W / 2], dir: [1, 0] },
    { id: "duct-supplyair", at: [L + 1.6, W - k - m / 2], dir: [1, 0] },
    { id: "electrical-powerbalanced", at: [L + cbd, W - cbx - cbw / 2], dir: [0, 0] },
    { id: "pipe-drain", at: [n("Drain Offset From Return"), W], dir: [0, 1] },
    { id: oa, at: [-mbl / 2, W / 2 - (rcw ? 6 : 0)], dir: [0, 0] },
    {
      id: oa === "duct-outsideair-top" ? "duct-outsideair-bottom" : "duct-outsideair-top",
      at: [-mbl / 2, W / 2 + 6],
      dir: [0, 0],
    },
  );
  return { shapes, dims, ports };
}

/**
 * The family drawn from its own numbers for one type: a plan or the supply-face elevation.
 * It is a drawing of the spec, not a Revit render, and says so. Every dimension is its parameter:
 * pressing one selects it, and its line wears the parameter's provenance (dashed = estimated).
 */
export function Drawing(p: {
  env: Env;
  view: "plan" | "front";
  selParam?: string | null;
  selConnector?: string | null;
  evidence: (param: string) => Evidence;
  text: (param: string) => string;
  onParam?: (param: string) => void;
  onConnector?: (id: string) => void;
  caption?: ReactNode;
}) {
  const [ref, size] = useSize();
  const { shapes, dims, ports } = layout(p.env, p.view);
  const xs = shapes.flatMap((s) => [s.x, s.x + s.w]);
  const ys = shapes.flatMap((s) => [s.y, s.y + s.h]);
  const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
  const pad = 46;
  const k = Math.min((size.w - 2 * pad) / (x1 - x0), (size.h - 2 * pad) / (y1 - y0));
  const ox = (size.w - (x1 - x0) * k) / 2 - x0 * k;
  const oy = (size.h - (y1 - y0) * k) / 2 - y0 * k;
  const X = (x: number) => Math.round(ox + x * k) + 0.5;
  const Y = (y: number) => Math.round(oy + y * k) + 0.5;
  return (
    <div ref={ref} className="pf-drawing relative min-h-0 min-w-0 flex-1">
      <svg width={size.w} height={size.h} role="img" aria-label={`${p.view} of ${p.env.type}`}>
        {shapes.map((s, i) =>
          s.w <= 0 || s.h <= 0 ? null : (
            <g key={i} data-shape={s.cls} data-ghost={s.ghost || undefined}>
              <rect x={X(s.x)} y={Y(s.y)} width={s.w * k} height={s.h * k} />
              {s.label && s.w * k > 56 && s.h * k > 16 && (
                <text
                  x={X(s.x) + 4}
                  y={s.cls === "clear" ? Y(s.y + s.h) - 5 : Y(s.y) + 12}
                  className="pf-shape-label"
                >
                  {s.label}
                  {s.ghost ? " (off)" : ""}
                </text>
              )}
            </g>
          ),
        )}
        {dims.map((d) => {
          const e = p.evidence(d.param);
          const horizontal = d.a[1] === d.b[1];
          const [ax, ay, bx, by] = horizontal
            ? [X(d.a[0]), Y(d.a[1]) + d.off, X(d.b[0]), Y(d.b[1]) + d.off]
            : [X(d.a[0]) + d.off, Y(d.a[1]), X(d.b[0]) + d.off, Y(d.b[1])];
          const [mx, my] = [(ax + bx) / 2, (ay + by) / 2];
          const label = `${e.letter ? `${e.letter} ` : ""}${parseFloat(p.text(d.param)) || 0}`;
          const tw = label.length * 6.6 + 6;
          const [tx, ty] = horizontal
            ? [mx, my + (d.off < 0 ? -5 : 13)]
            : [mx + (d.off < 0 ? -tw / 2 - 3 : tw / 2 + 3), my + 4];
          return (
            <g
              key={d.param}
              className="pf-dim"
              data-kind={e.kind}
              data-off={e.agrees === false || undefined}
              data-sel={p.selParam === d.param || undefined}
              role="button"
              tabIndex={0}
              aria-label={`${d.param} ${p.text(d.param)}, ${KIND_WORD[e.kind]}`}
              onClick={() => p.onParam?.(d.param)}
              onKeyDown={(ev) => ev.key === "Enter" && p.onParam?.(d.param)}
            >
              <rect x={tx - tw / 2} y={ty - 11} width={tw} height={15} className="pf-dim-plate" />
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
        {ports.map((port) => {
          const c = p.env.spec.connectors[port.id];
          if (!c) return null;
          const gate = gateOfPlane(p.env.spec, c.on);
          const dangling = !!gate && !evaluate(p.env, gate);
          const [cx, cy] = [X(port.at[0]) + port.dir[0] * 9, Y(port.at[1]) + port.dir[1] * 9];
          const out = c.flowDirection === "Out" ? 1 : -1;
          return (
            <g
              key={port.id}
              className="pf-port"
              data-domain={c.domain}
              data-dangling={dangling || undefined}
              data-sel={p.selConnector === port.id || undefined}
              role="button"
              tabIndex={0}
              aria-label={`${connectorName(port.id, c)} connector${dangling ? ", dangling" : ""}`}
              onClick={() => p.onConnector?.(port.id)}
              onKeyDown={(ev) => ev.key === "Enter" && p.onConnector?.(port.id)}
            >
              <circle cx={cx} cy={cy} r={7} />
              {c.domain === "Electrical" ? (
                <path d={`M${cx - 2} ${cy - 4}l3 3h-4l3 4`} />
              ) : port.dir[0] || port.dir[1] ? (
                <path
                  d={`M${cx - port.dir[0] * 4 * out} ${cy - port.dir[1] * 4 * out}L${cx + port.dir[0] * 4 * out} ${cy + port.dir[1] * 4 * out}`}
                  markerEnd="url(#pf-arrow)"
                />
              ) : (
                <circle cx={cx} cy={cy} r={2} className="pf-port-dot" />
              )}
            </g>
          );
        })}
        <defs>
          <marker
            id="pf-arrow"
            viewBox="0 0 6 6"
            refX="5"
            refY="3"
            markerWidth="5"
            markerHeight="5"
            orient="auto"
          >
            <path d="M0 0L6 3L0 6z" className="pf-arrowhead" />
          </marker>
        </defs>
      </svg>
      <p className="pointer-events-none absolute inset-x-2 bottom-1 flex justify-between text-ink-2">
        <span className="caps">{p.view === "plan" ? "plan · airflow →" : "supply face"}</span>
        <span>{p.caption ?? "drawn from the spec, not a Revit render"}</span>
      </p>
    </div>
  );
}
