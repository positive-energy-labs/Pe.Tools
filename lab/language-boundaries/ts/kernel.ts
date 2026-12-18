/**
 * The lab's engineering kernel, the same algorithm as dotnet/Lab.Engine/Kernel.cs line for line: classify each open
 * end's raw neighbourhood under the rules, walk each side of one fan, price every leg at both flow bounds
 * (Altshul-Tsal friction exactly as ducts-domain loss-physics.ts; fittings C x Pv) and state honest bounds (an end that
 * does not close leaves the upper bound unknown). Pure data in, pure data out: it runs in Node, a browser, or a worker.
 */
import type { Rules } from "./rules.ts";

export interface Connector {
  index: number;
  point: number[];
  shape: string;
  diameterIn?: number | null;
  widthIn?: number | null;
  heightIn?: number | null;
  classification?: string | null;
  connectedTo?: { elementId: number; connector: number } | null;
  facing?: number[] | null;
}
export interface El {
  id: number;
  kind: string;
  partType?: string | null;
  family?: string | null;
  lengthFt: number;
  roughnessFt: number;
  shape: string;
  widthIn?: number | null;
  heightIn?: number | null;
  diameterIn?: number | null;
  connectors: Connector[];
}
/** Raw near measurement around one open end: physics only (distance, facing cosine), no policy. */
export interface RawNear {
  elementId: number;
  connector: number;
  gapIn: number;
  facingDot: number | null;
}
export type NearMap = ReadonlyMap<string, readonly RawNear[]>;
export const key = (id: number, c: number) => `${id}:${c}`;
const conn = (e: El, i: number) => e.connectors.find((c) => c.index === i);

/** C#'s capture (the `ducts.snapshot.*` wire) as kernel elements: Boundary 1's "raw physical facts". */
export function elementsOf(snapshot: { nodes: any[]; segments: any[] }): Map<number, El> {
  const all: El[] = [
    ...snapshot.nodes.map((n) => ({
      id: n.id, kind: n.kind, partType: n.partType ?? null, family: n.family ?? null,
      lengthFt: 0, roughnessFt: 0.0003, shape: "other", connectors: n.connectors,
    })),
    ...snapshot.segments.map((s) => ({
      id: s.id, kind: s.kind, lengthFt: s.lengthFt, roughnessFt: s.roughness?.valueFt ?? 0.0003, shape: s.shape,
      widthIn: s.widthIn, heightIn: s.heightIn, diameterIn: s.diameterIn, connectors: s.connectors,
    })),
  ];
  const byId = new Map<number, El>();
  for (const e of all) if (!byId.has(e.id)) byId.set(e.id, e);
  return byId;
}

/** The capture's measured neighbourhoods with C#'s policy booleans (opposed, aligned, autoJoin) dropped. */
export function rawNearOf(issues: any[] | undefined): Map<string, RawNear[]> {
  const near = new Map<string, RawNear[]>();
  for (const i of issues ?? [])
    if (i.kind === "open-end" && i.near && i.connector != null)
      near.set(key(i.elementId, i.connector), i.near.ports.map((p: any) => ({
        elementId: p.elementId, connector: p.connector, gapIn: p.gapIn, facingDot: p.facingDot ?? null,
      })));
  return near;
}

const vacant = (near: readonly RawNear[] | undefined, byId: ReadonlyMap<number, El>) =>
  (near ?? [])
    .filter((p) => { const e = byId.get(p.elementId); const c = e && conn(e, p.connector); return !!c && !c.connectedTo; })
    .sort((a, b) => a.gapIn - b.gapIn || a.elementId - b.elementId || a.connector - b.connector);

export function classify(near: readonly RawNear[] | undefined, byId: ReadonlyMap<number, El>, r: Rules) {
  const p = vacant(near, byId).find((p) => p.facingDot != null && p.facingDot <= -r.opposedCos && p.gapIn <= r.autoJoinGapIn);
  return p ? { elementId: p.elementId, connector: p.connector, gapIn: p.gapIn } : null;
}

// ---- loss physics: ducts-domain loss-physics.ts, verbatim formulas ----
const RHO = 0.075;
type Section = { areaFt2: number; dhIn: number };
const section = (shape: string, d?: number | null, w?: number | null, h?: number | null): Section | null =>
  shape === "round" && d! > 0 ? { areaFt2: (Math.PI / 4) * Math.pow(d! / 12, 2), dhIn: d! }
  : shape === "rectangular" && w! > 0 && h! > 0 ? { areaFt2: (w! * h!) / 144, dhIn: (2 * w! * h!) / (w! + h!) }
  : null;
const altshul = (dhIn: number, eps: number, re: number) => {
  const f0 = re > 0 ? 0.11 * Math.pow((12 * eps) / dhIn + 68 / re, 0.25) : 0;
  return f0 >= 0.018 ? f0 : 0.85 * f0 + 0.0028;
};
const pv = (fpm: number) => RHO * Math.pow(fpm / 1097, 2);
const friction = (s: Section, cfm: number, lengthFt: number, eps: number) => {
  const fpm = cfm / s.areaFt2;
  if (!(fpm > 0)) return 0;
  const f = altshul(s.dhIn, eps, 8.56 * s.dhIn * fpm);
  return s.dhIn > 0 ? ((12 * f * lengthFt) / s.dhIn) * pv(fpm) : 0;
};

export interface Leg { id: string; kind: string; elementId: number; lengthFt: number | null; dhIn: number | null; c: number | null; dpLo: number; dpHi: number; assumed: boolean }
export interface End { kind: string; elementId: number; connector: number | null }
export interface Blocker { id: string; kind: string; gapIn: number | null }
export interface AutoJoin { from: string; to: string; gapIn: number }
export interface Proposal { kind: string; from: string; to: string; gapIn: number; extensionFt: number }
export interface Bounds { lowInWg: number; highInWg: number | null; complete: boolean }
export interface Side { name: string; port: number; legs: Leg[]; end: End; blockers: Blocker[]; autoJoins: AutoJoin[]; proposals: Proposal[]; bounds: Bounds }
export interface Result { autoJoinGapIn: number; sides: Side[] }

export function run(byId: ReadonlyMap<number, El>, near: NearMap, unitId: number, portIndex: number, r: Rules): Result {
  const unit = byId.get(unitId)!;
  const sides = [walk("supply", unit, portIndex, byId, near, r)];
  for (const c of [...unit.connectors].filter((c) => c.index !== portIndex && (c.classification ?? "").includes("Return")).sort((a, b) => a.index - b.index))
    sides.push(walk("return", unit, c.index, byId, near, r));
  return { autoJoinGapIn: r.autoJoinGapIn, sides };
}

function walk(name: string, unit: El, port: number, byId: ReadonlyMap<number, El>, near: NearMap, r: Rules): Side {
  const legs: Leg[] = [], blockers: Blocker[] = [], autoJoins: AutoJoin[] = [], proposals: Proposal[] = [];
  const visited = new Set([unit.id]);
  let el = unit, out = port;
  let end: End;
  for (;;) {
    const c = conn(el, out)!;
    let next: El | undefined, inIdx: number;
    if (c.connectedTo) {
      next = byId.get(c.connectedTo.elementId);
      if (!next) {
        end = { kind: "outside-read", elementId: el.id, connector: out };
        blockers.push({ id: `open-end:${el.id}:${out}`, kind: "outside-read", gapIn: null });
        break;
      }
      inIdx = c.connectedTo.connector;
    } else {
      const around = near.get(key(el.id, out));
      const mate = classify(around, byId, r);
      if (mate) {
        autoJoins.push({ from: key(el.id, out), to: key(mate.elementId, mate.connector), gapIn: mate.gapIn });
        legs.push(gap(el.id, out, c, mate.gapIn, r));
        next = byId.get(mate.elementId)!;
        inIdx = mate.connector;
      } else {
        end = { kind: "open-end", elementId: el.id, connector: out };
        const best = vacant(around, byId).find((p) => p.facingDot != null && p.facingDot <= -r.opposedCos && p.gapIn <= r.candidateBoxIn);
        if (best) {
          blockers.push({ id: `inferred-join:${el.id}:${out}`, kind: "inferred-join", gapIn: best.gapIn });
          proposals.push({ kind: "join", from: key(el.id, out), to: key(best.elementId, best.connector), gapIn: best.gapIn, extensionFt: best.gapIn / 12 });
        } else blockers.push({ id: `open-end:${el.id}:${out}`, kind: "open-end", gapIn: null });
        break;
      }
    }
    if (next.kind === "cap") {
      legs.push({ id: `cap:${next.id}`, kind: "cap", elementId: next.id, lengthFt: null, dhIn: null, c: null, dpLo: 0, dpHi: 0, assumed: false });
      end = { kind: "cap", elementId: next.id, connector: null };
      break;
    }
    if (visited.has(next.id)) { end = { kind: "loop", elementId: next.id, connector: inIdx }; break; }
    visited.add(next.id);
    legs.push(price(next, inIdx, r));
    const others = next.connectors.filter((x) => x.index !== inIdx);
    if (others.length !== 1) { end = { kind: next.kind === "equipment" ? "equipment" : "branch", elementId: next.id, connector: null }; break; }
    el = next;
    out = others[0]!.index;
  }
  const closed = end.kind === "cap" || end.kind === "equipment";
  const sum = (f: (l: Leg) => number) => legs.reduce((a, l) => a + f(l), 0);
  return { name, port, legs, end, blockers, autoJoins, proposals,
    bounds: { lowInWg: sum((l) => l.dpLo), highInWg: closed ? sum((l) => l.dpHi) : null, complete: closed && blockers.length === 0 } };
}

function gap(id: number, idx: number, c: Connector, gapIn: number, r: Rules): Leg {
  const s = section(c.shape, c.diameterIn, c.widthIn, c.heightIn);
  const len = gapIn / 12;
  return { id: `gap:${id}:${idx}`, kind: "gap", elementId: id, lengthFt: len, dhIn: s?.dhIn ?? null, c: null,
    dpLo: s ? friction(s, r.flowBoundsCfm[0], len, 0.0003) : 0, dpHi: s ? friction(s, r.flowBoundsCfm[1], len, 0.0003) : 0, assumed: true };
}

function price(e: El, inIdx: number, r: Rules): Leg {
  const [lo, hi] = r.flowBoundsCfm;
  if (e.kind === "duct" || e.kind === "flex") {
    const s = section(e.shape, e.diameterIn, e.widthIn, e.heightIn);
    return { id: `duct:${e.id}`, kind: e.kind, elementId: e.id, lengthFt: e.lengthFt, dhIn: s?.dhIn ?? null, c: null,
      dpLo: s ? friction(s, lo, e.lengthFt, e.roughnessFt) : 0, dpHi: s ? friction(s, hi, e.lengthFt, e.roughnessFt) : 0, assumed: false };
  }
  if (e.kind === "fitting") {
    const c = conn(e, inIdx)!;
    const s = section(c.shape, c.diameterIn, c.widthIn, c.heightIn);
    const k = (e.partType != null ? r.fittingC[e.partType] : undefined) ?? r.fittingCDefault;
    return { id: `fitting:${e.id}`, kind: "fitting", elementId: e.id, lengthFt: null, dhIn: s?.dhIn ?? null, c: k,
      dpLo: s ? k * pv(lo / s.areaFt2) : 0, dpHi: s ? k * pv(hi / s.areaFt2) : 0, assumed: false };
  }
  return { id: `component:${e.id}`, kind: "component", elementId: e.id, lengthFt: null, dhIn: null, c: null,
    dpLo: r.componentDropBoundsInWg[0], dpHi: r.componentDropBoundsInWg[1], assumed: true };
}

export interface SideDiff { name: string; port: number; endFrom: string; endTo: string; boundsFrom: Bounds; boundsTo: Bounds; legsFrom: number; legsTo: number }
export interface Diff { from: number; to: number; autoJoinsAdded: string[]; blockersRemoved: string[]; blockersAdded: string[]; proposalsRemoved: string[]; proposalsAdded: string[]; sides: SideDiff[] }

export function compare(a: Result, b: Result): Diff {
  const J = (x: Result) => x.sides.flatMap((s) => s.autoJoins.map((j) => `${j.from}>${j.to}`));
  const B = (x: Result) => x.sides.flatMap((s) => s.blockers.map((j) => j.id));
  const P = (x: Result) => x.sides.flatMap((s) => s.proposals.map((j) => `${j.kind}:${j.from}>${j.to}`));
  const minus = (p: string[], q: string[]) => [...new Set(p)].filter((x) => !q.includes(x));
  const E = (e: End) => `${e.kind}:${e.elementId}${e.connector != null ? ":" + e.connector : ""}`;
  return {
    from: a.autoJoinGapIn, to: b.autoJoinGapIn,
    autoJoinsAdded: minus(J(b), J(a)), blockersRemoved: minus(B(a), B(b)), blockersAdded: minus(B(b), B(a)),
    proposalsRemoved: minus(P(a), P(b)), proposalsAdded: minus(P(b), P(a)),
    sides: a.sides.map((x, i) => { const y = b.sides[i]!; return { name: x.name, port: x.port, endFrom: E(x.end), endTo: E(y.end), boundsFrom: x.bounds, boundsTo: y.bounds, legsFrom: x.legs.length, legsTo: y.legs.length }; }),
  };
}

/** Recompute one pair's raw gap and lateral offset from connector points (Boundary 1 checks C#'s measured gap). */
export function rawPair(byId: ReadonlyMap<number, El>, from: string, to: string) {
  const at = (k: string) => { const [id, c] = k.split(":").map(Number); return conn(byId.get(id!)!, c!)!; };
  const a = at(from), b = at(to);
  const d = [0, 1, 2].map((i) => b.point[i]! - a.point[i]!);
  const za = a.facing ?? [0, 0, 0];
  const along = d[0]! * za[0]! + d[1]! * za[1]! + d[2]! * za[2]!;
  return {
    gapIn: Math.hypot(...d) * 12,
    lateralIn: Math.hypot(...[0, 1, 2].map((i) => d[i]! - za[i]! * along)) * 12,
  };
}
