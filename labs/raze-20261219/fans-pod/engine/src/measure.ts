/**
 * Re-measure an open end's port neighbourhood from the capture's raw connector geometry, under any
 * auto-join gap. This is a line-for-line port of the port half of `DuctHealth.Near`
 * (dotnet/Pe.Shared.RevitData/Ducts/DuctHealth.cs: gap, facing, opposed, aligned, autoJoin) so a
 * saved capture can answer a new threshold without trusting the flags C# stamped under the old one.
 *
 * It also says, per port, whether the capture CAN answer: a port on an element the read did not
 * keep has a recorded gap and facing but no vacancy, so under a wider gap it is unanswerable, never
 * guessed. Faces and bodies do not depend on the auto-join gap and are carried through unchanged.
 */
type V3 = readonly number[];
export interface Conn {
  index: number;
  kind?: string;
  point: V3;
  facing?: V3 | null;
  connectedTo?: { elementId: number; connector: number } | null;
  widthIn?: number | null;
  heightIn?: number | null;
  diameterIn?: number | null;
  shape?: string | null;
  classification?: string | null;
  widthAxis?: V3 | null;
}
export interface El {
  id: number;
  kind: string;
  point?: V3 | null;
  polyline?: V3[];
  connectors: Conn[];
  category?: string | null;
  family?: string | null;
  type?: string | null;
  uniqueId?: string | null;
  systemName?: string | null;
  widthIn?: number | null;
  heightIn?: number | null;
  diameterIn?: number | null;
}
export interface NearPort {
  elementId: number;
  connector: number;
  gapIn: number;
  facingDot: number | null;
  opposed: boolean;
  aligned: boolean;
  autoJoin: boolean;
  cappedBy?: number | null;
}
export interface Capture {
  nodes: El[];
  segments: El[];
  issues: {
    id: string;
    kind: string;
    elementId: number;
    connector?: number | null;
    point?: V3 | null;
    note?: string;
    near?: { ports: NearPort[]; faces: unknown[]; bodies: unknown[] } | null;
  }[];
  tolerances?: { candidateBoxIn?: number; autoJoinGapIn?: number } | null;
}

// DuctHealth.cs constants, one home there; copied here because the Pod must run without .NET.
export const OPPOSED_COS = 0.9;
export const ALIGNED_LATERAL_IN = 0.5;

const sub = (a: V3, b: V3) => [a[0]! - b[0]!, a[1]! - b[1]!, a[2]! - b[2]!];
const dot = (a: V3, b: V3) => a[0]! * b[0]! + a[1]! * b[1]! + a[2]! * b[2]!;
const norm = (a: V3) => Math.sqrt(dot(a, a));
const unit = (a: V3) => {
  const n = norm(a);
  return n > 0 ? a.map((x) => x / n) : null;
};
const isSegment = (e: El) => Array.isArray(e.polyline);

/** `DuctHealth.AxisOf`: a connector's outward axis. */
export function axisOf(e: El, c: Conn): number[] | null {
  if (c.kind === "curve" && isSegment(e)) return null;
  if (c.facing?.length === 3) {
    const f = unit(c.facing);
    if (f) return f;
  }
  if (isSegment(e)) {
    const poly = e.polyline!;
    if (poly.length < 2) return null;
    const first = norm(sub(c.point, poly[0]!)) <= norm(sub(c.point, poly[poly.length - 1]!));
    return first
      ? unit(sub(poly[0]!, poly[1]!))
      : unit(sub(poly[poly.length - 1]!, poly[poly.length - 2]!));
  }
  const outward = sub(c.point, e.point!);
  if (norm(outward) > 0.01) return unit(outward);
  const others = e.connectors.filter((o) => o !== c && o.point.length === 3);
  if (!others.length) return null;
  const mid = [0, 1, 2].map((k) => others.reduce((s, o) => s + o.point[k]!, 0) / others.length);
  return unit(sub(c.point, mid));
}

/** One end-to-end pair measured the way `DuctHealth.Near` measures it, plus the signed split it hides. */
export function measurePair(self: El, port: Conn, other: El, c: Conn, autoJoinGapIn: number) {
  const gapIn = norm(sub(c.point, port.point)) * 12;
  const a = axisOf(self, port);
  const b = axisOf(other, c);
  const facing = a && b ? dot(a, b) : null;
  const opposed = facing != null && facing <= -OPPOSED_COS;
  let aligned = false;
  let axialIn: number | null = null;
  let lateralIn: number | null = null;
  if (a) {
    const d = sub(c.point, port.point);
    const axial = dot(d, a);
    const lateral = norm(d.map((x, i) => x - a[i]! * axial));
    axialIn = axial * 12;
    lateralIn = lateral * 12;
    if (b && opposed) aligned = axial >= -1e-6 && lateral * 12 <= ALIGNED_LATERAL_IN;
  }
  const autoJoin = !c.connectedTo && opposed && gapIn <= autoJoinGapIn;
  return { gapIn, facingDot: facing, opposed, aligned, autoJoin, axialIn, lateralIn };
}

export type PortAnswer =
  /** Recomputed from both connectors' raw geometry and the partner's vacancy. */
  | "remeasured"
  /** The partner is outside the read, but its recorded gap is past the new threshold: certainly no auto-join. */
  | "threshold-only"
  /** The partner is outside the read and within the new threshold: its vacancy is unknown. */
  | "unanswerable";

export interface PortVerdict extends NearPort {
  answer: PortAnswer;
  axialIn: number | null;
  lateralIn: number | null;
  captured: NearPort;
  /** The captured flags disagree with this re-measure at the capture's OWN threshold (a port-fidelity failure). */
  driftAtCaptureThreshold: string[];
}
export interface EndVerdict {
  issueId: string;
  elementId: number;
  connector: number;
  ports: PortVerdict[];
  autoJoinPartner: { elementId: number; connector: number; gapIn: number } | null;
}
export interface Remeasure {
  autoJoinGapIn: number;
  capturedAutoJoinGapIn: number | null;
  capturedCandidateBoxIn: number | null;
  /** Whether this capture can answer the requested threshold at all, and why not. */
  sufficient: boolean;
  insufficient: string[];
  ends: EndVerdict[];
  /** The capture with every near port re-flagged and the tolerances stating the threshold used. */
  snapshot: Capture;
}

const close = (a: number | null, b: number | null | undefined, tol: number) =>
  a == null || b == null ? a == null && b == null : Math.abs(a - b) <= tol;

export function remeasure(capture: Capture, autoJoinGapIn: number): Remeasure {
  const all = [...capture.nodes, ...capture.segments];
  const byId = new Map(all.map((e) => [e.id, e]));
  const capturedT = capture.tolerances?.autoJoinGapIn ?? null;
  const box = capture.tolerances?.candidateBoxIn ?? null;
  const insufficient: string[] = [];
  if (box == null || autoJoinGapIn > box)
    insufficient.push(
      `the capture listed neighbours only within ${box ?? "an unstated"} in; a ${autoJoinGapIn} in gap needs a wider read`,
    );
  const ends: EndVerdict[] = [];
  const issues = capture.issues.map((issue) => {
    if (issue.kind !== "open-end" || !issue.near || issue.connector == null) return issue;
    const self = byId.get(issue.elementId);
    const port = self?.connectors.find((c) => c.index === issue.connector);
    if (!self || !port) {
      insufficient.push(`${issue.id}: the open end's own element is not in the capture`);
      return issue;
    }
    const ports: PortVerdict[] = issue.near.ports.map((captured) => {
      const other = byId.get(captured.elementId);
      const c = other?.connectors.find((x) => x.index === captured.connector);
      if (other && c) {
        const m = measurePair(self, port, other, c, autoJoinGapIn);
        const atOwn = capturedT == null ? null : measurePair(self, port, other, c, capturedT);
        const drift = !atOwn
          ? ["capture states no auto-join gap"]
          : [
              ...(close(atOwn.gapIn, captured.gapIn, 1e-6) ? [] : ["gapIn"]),
              ...(close(atOwn.facingDot, captured.facingDot, 1e-6) ? [] : ["facingDot"]),
              ...(atOwn.opposed === captured.opposed ? [] : ["opposed"]),
              ...(atOwn.aligned === captured.aligned ? [] : ["aligned"]),
              ...(atOwn.autoJoin === captured.autoJoin ? [] : ["autoJoin"]),
            ];
        const { axialIn, lateralIn, ...flags } = m;
        return {
          ...captured,
          ...flags,
          answer: "remeasured" as const,
          axialIn,
          lateralIn,
          captured,
          driftAtCaptureThreshold: drift,
        };
      }
      const certain = captured.gapIn > autoJoinGapIn;
      if (!certain)
        insufficient.push(
          `${issue.id}: partner ${captured.elementId}:${captured.connector} sits ${captured.gapIn.toFixed(3)} in away, outside the read; its vacancy is unknown`,
        );
      return {
        ...captured,
        autoJoin: certain ? false : captured.autoJoin,
        answer: certain ? ("threshold-only" as const) : ("unanswerable" as const),
        axialIn: null,
        lateralIn: null,
        captured,
        driftAtCaptureThreshold: [],
      };
    });
    const mate = ports.find((p) => p.autoJoin);
    ends.push({
      issueId: issue.id,
      elementId: issue.elementId,
      connector: issue.connector,
      ports,
      autoJoinPartner: mate
        ? { elementId: mate.elementId, connector: mate.connector, gapIn: mate.gapIn }
        : null,
    });
    const near = {
      ...issue.near,
      ports: ports.map(
        ({ answer: _a, axialIn: _x, lateralIn: _l, captured: _c, driftAtCaptureThreshold: _d, ...p }) => p,
      ),
    };
    return { ...issue, near };
  });
  // DuctHealth.Assess raises a near-miss beside an open end that has an auto-join mate; keep that pairing.
  const nearMisses = ends.flatMap((e) => {
    if (!e.autoJoinPartner) return [];
    const src = capture.issues.find((i) => i.id === e.issueId)!;
    const id = `near-miss:${e.elementId}:${e.connector}`;
    return capture.issues.some((i) => i.id === id)
      ? []
      : [
          {
            id,
            kind: "near-miss",
            elementId: e.elementId,
            connector: e.connector,
            point: src.point,
            note: `vacant opposed ${e.autoJoinPartner.elementId}:${e.autoJoinPartner.connector} is ${e.autoJoinPartner.gapIn.toFixed(3)} in away (auto-join gap ${autoJoinGapIn} in)`,
          },
        ];
  });
  const kept = issues.filter(
    (i) => !(i.kind === "near-miss" && !ends.some((e) => e.autoJoinPartner && i.id === `near-miss:${e.elementId}:${e.connector}`)),
  );
  return {
    autoJoinGapIn,
    capturedAutoJoinGapIn: capturedT,
    capturedCandidateBoxIn: box,
    sufficient: insufficient.length === 0,
    insufficient,
    ends,
    snapshot: {
      ...capture,
      issues: [...kept, ...nearMisses],
      tolerances: { ...capture.tolerances, autoJoinGapIn },
    },
  };
}
