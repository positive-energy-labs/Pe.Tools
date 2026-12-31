import { transitionGeometry } from "../geometry.ts";
import { sectionOf } from "../loss-physics.ts";
import type { FittingFacts, Flows, Leg, Port } from "../loss-rules.ts";
import { peerTarget } from "./inferred-joins.ts";
import type { DuctSnapshot } from "../types.ts";

export type Node = DuctSnapshot["nodes"][number];
export type Segment = DuctSnapshot["segments"][number];
export type Connector = Node["connectors"][number];

export const factOf = (node: Node, key: string) =>
  node.facts.find((f) => f.key === key)?.value ?? null;

export const portOf = (c: Connector | undefined): Port | null =>
  c
    ? {
        shape: c.shape,
        section: sectionOf(c.shape, c.diameterIn, c.widthIn, c.heightIn),
        widthIn: c.widthIn,
        heightIn: c.heightIn,
      }
    : null;

export const segmentSection = (s: Segment) =>
  sectionOf(s.shape, s.diameterIn, s.widthIn, s.heightIn);

export const isTap = (node: Node | null | undefined) =>
  !!node && (node.partType?.startsWith("Tap") === true || factOf(node, "takeoff") === 1);

export interface LegFlows {
  through: number;
  branch?: number;
  upstreamMain?: number;
  downstreamMain?: number;
}

export const ruleFlows = (f: LegFlows): Flows => ({
  q: f.through,
  qb: f.branch,
  qc: f.upstreamMain,
  qs: f.downstreamMain,
});

export interface FittingTraversal {
  fitting: Node;
  inlet: Connector | undefined;
  outlet: Connector | undefined;
  main?: Segment | null;
  converging?: boolean;
  bullhead?: boolean;
}

export function teePorts(node: Node, inlet: Connector | undefined) {
  if (
    node.partType !== "Tee" ||
    node.connectors.length !== 3 ||
    !inlet?.facing ||
    (inlet.shape !== "round" && inlet.shape !== "rectangular") ||
    /vane/i.test(`${node.family} ${node.type}`)
  )
    return null;
  const dot = (a: number[], b: number[]) =>
    a.reduce((sum, v, k) => sum + v * b[k]!, 0) / (Math.hypot(...a) * Math.hypot(...b));
  const straight = node.connectors.find(
    (c) => c.index !== inlet.index && c.facing && dot(inlet.facing!, c.facing) < -0.99,
  );
  const branch = node.connectors.find(
    (c) => c.index !== inlet.index && c.index !== straight?.index,
  );
  return straight?.shape === inlet.shape &&
    branch?.shape === inlet.shape &&
    branch.facing &&
    Math.abs(dot(inlet.facing, branch.facing)) < 0.01
    ? { straight, branch }
    : null;
}

export function fittingFacts({
  fitting: node,
  inlet: walkedInlet,
  outlet: walkedOutlet,
  main,
  converging,
  bullhead,
}: FittingTraversal): FittingFacts {
  const tap = isTap(node) || (node.kind === "terminal" && !!main);
  const transition = node.partType === "Transition";
  const physical = transition ? transitionGeometry(node) : null;
  const walked = physical != null && physical.inlet == null;
  const inlet = physical?.inlet ?? walkedInlet ?? node.connectors[0];
  const outlet = physical?.outlet ?? (tap ? undefined : walkedOutlet);
  const tee = teePorts(node, inlet);
  const arm = !tee && outlet && inlet ? teePorts(node, outlet) : null;
  const fromBranch =
    arm &&
    arm.branch.index === inlet?.index &&
    teePorts(node, arm.straight)?.branch.index === inlet.index &&
    arm.straight.diameterIn === outlet?.diameterIn &&
    arm.straight.widthIn === outlet?.widthIn &&
    arm.straight.heightIn === outlet?.heightIn;
  const inletPort = portOf(inlet) ?? { shape: "other", section: null };
  const outletPort = portOf(outlet);
  const ratio =
    inletPort.section && outletPort?.section
      ? outletPort.section.areaFt2 / inletPort.section.areaFt2
      : null;
  const mainArea = factOf(node, "mainArea");
  const mainPort: Port | null = !tap
    ? null
    : mainArea != null
      ? {
          shape: main?.shape ?? "round",
          section: { areaFt2: mainArea, dhIn: 12 * Math.sqrt((4 * mainArea) / Math.PI) },
        }
      : main
        ? { shape: main.shape, section: segmentSection(main) }
        : null;
  return {
    kind: node.kind === "accessory" ? "accessory" : "fitting",
    family: node.family ?? null,
    type: node.type,
    partType: node.partType ?? null,
    rOverD:
      factOf(node, "rOverD") ??
      (factOf(node, "centerRadius") != null && (node.connectors[0]?.diameterIn ?? 0) > 0
        ? Math.round((factOf(node, "centerRadius")! / node.connectors[0]!.diameterIn!) * 1e4) / 1e4
        : null),
    centerRadiusIn: factOf(node, "centerRadius"),
    ...(tee &&
    outlet &&
    inletPort.section &&
    portOf(tee.branch)?.section &&
    portOf(tee.straight)?.section
      ? {
          junction: {
            branch: portOf(tee.branch)!,
            straight: portOf(tee.straight)!,
            leg: outlet.index === tee.branch.index ? ("Cb" as const) : ("Cs" as const),
          },
        }
      : {}),
    aoOverA1: transition ? ratio : (factOf(node, "aoOverA1") ?? ratio),
    angleDeg: physical ? physical.angleDeg : factOf(node, "angle"),
    ...(walked
      ? { note: "oriented by the asserted walk; its connectors state no In/Out pair" }
      : {}),
    inputError: physical?.error,
    inlet: inletPort,
    outlet: outletPort,
    main: fromBranch ? outletPort : mainPort,
    abOverAc: factOf(node, "abOverAc"),
    takeoff: tap,
    ...(converging ? { converging: true } : {}),
    ...(bullhead || fromBranch ? { bullhead: true } : {}),
  };
}

const dist = (p: number[], q: number[]) => Math.hypot(...p.map((v, k) => v - q[k]!));

export function tapDistance(duct: Segment, tap: Node, upstream: Connector | undefined): number {
  const curve = duct.connectors.find((c) => peerTarget(c)?.elementId === tap.id);
  const at = curve?.point ?? tap.point;
  if (!at) throw Error(`Tap ${tap.id} has no position in this snapshot`);
  return ductStation(duct, at, upstream);
}

export function ductStation(duct: Segment, at: number[], upstream?: Connector): number {
  const poly = duct.polyline;
  const legs = poly.slice(1).map((p, i) => dist(p, poly[i]!));
  const total = legs.reduce((a, b) => a + b, 0);
  if (total <= 0) return 0;
  let best = { d: Infinity, s: 0 };
  let run = 0;
  poly.slice(1).forEach((b, i) => {
    const a = poly[i]!;
    const ab = b.map((v, k) => v - a[k]!);
    const len2 = ab.reduce((s, v) => s + v * v, 0);
    const dot = ab.reduce((s, v, k) => s + v * (at[k]! - a[k]!), 0);
    const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, dot / len2));
    const d = dist(
      a.map((v, k) => v + ab[k]! * t),
      at,
    );
    if (d < best.d) best = { d, s: run + t * legs[i]! };
    run += legs[i]!;
  });
  const fromEnd =
    upstream != null && dist(upstream.point, poly.at(-1)!) < dist(upstream.point, poly[0]!);
  const s = fromEnd ? total - best.s : best.s;
  return Math.max(0, Math.min(duct.lengthFt, (s / total) * duct.lengthFt));
}

export interface TapOn {
  tap: Node;
  branchCfm: number;
}

export type DuctPiece =
  | { kind: "friction"; lengthFt: number; cfm: number }
  | { kind: "tap-straight"; tap: Node; leg: Leg; flows: LegFlows; atFt: number }
  | { kind: "tap-branch"; tap: Node; leg: Leg; flows: LegFlows; atFt: number };

export function splitTappedDuct(args: {
  duct: Segment;
  upstream: Connector | undefined;
  upstreamCfm: number;
  startFt?: number;
  taps: readonly TapOn[];
  leaveBy?: number | null;
}): DuctPiece[] {
  const { duct, upstream, upstreamCfm, taps, leaveBy = null } = args;
  const ordered = taps
    .map((t) => ({ ...t, pos: tapDistance(duct, t.tap, upstream) }))
    .sort((a, b) => a.pos - b.pos || a.tap.id - b.tap.id);
  const pieces: DuctPiece[] = [];
  let q = upstreamCfm;
  let at = args.startFt ?? 0;
  const run = (lengthFt: number, cfm: number) => {
    if (lengthFt > 1e-9) pieces.push({ kind: "friction", lengthFt, cfm });
  };
  for (const t of ordered) {
    if (t.pos < at) continue;
    run(t.pos - at, q);
    at = t.pos;
    if (t.tap.id === leaveBy) {
      pieces.push({
        kind: "tap-branch",
        tap: t.tap,
        leg: "Cb",
        flows: {
          through: t.branchCfm,
          branch: t.branchCfm,
          upstreamMain: q,
          downstreamMain: q - t.branchCfm,
        },
        atFt: at,
      });
      return pieces;
    }
    if (t.branchCfm !== 0) {
      pieces.push({
        kind: "tap-straight",
        tap: t.tap,
        leg: "Cs",
        flows: {
          through: q,
          branch: Math.abs(t.branchCfm),
          upstreamMain: Math.max(q, q - t.branchCfm),
          downstreamMain: Math.min(q, q - t.branchCfm),
        },
        atFt: at,
      });
      q -= t.branchCfm;
    }
  }
  run(duct.lengthFt - at, q);
  return pieces;
}
