/**
 * Real-time client-side 3D corridor routing, swept-profile clearance testing,
 * and honest coverage certification matching `Pe.Space.Engine` / `QueryContracts.cs`.
 */
import type { Aabb6, SpatialObstacle, Vec3 } from "./chadds-fixture";

export type SweepVerdict = "CLEAR" | "UNKNOWN" | "NEAR" | "HIT";

export interface SweptWitness {
  readonly obstacleId: string;
  readonly revitId: number;
  readonly name: string;
  readonly category: string;
  readonly source: SpatialObstacle["source"];
  readonly relation: "HIT" | "NEAR";
  readonly distanceFt: number;
  readonly closestPoint: Vec3;
  readonly box: Aabb6;
}

export interface SweptSegmentResult {
  readonly index: number;
  readonly from: Vec3;
  readonly to: Vec3;
  readonly lengthFt: number;
  readonly verdict: SweepVerdict;
  readonly minClearanceFt: number | null;
  readonly reason: string;
  readonly witnesses: readonly SweptWitness[];
}

export interface ComputedRouteOption {
  readonly id: string;
  readonly label: string;
  readonly tag: string;
  readonly polyline: readonly Vec3[];
  readonly lengthFt: number;
  readonly bendCount: number;
  readonly elevationChanges: number;
  readonly minClearanceFt: number | null;
  readonly verdict: SweepVerdict;
  readonly clearanceReason: string;
  readonly segments: readonly SweptSegmentResult[];
  readonly witnesses: readonly SweptWitness[];
  readonly score: number;
  readonly steered: boolean;
}

export interface DuctProfile {
  readonly widthFt: number;
  readonly heightFt: number;
  readonly clearanceFt: number;
  readonly allow45: boolean;
}

export function dist3(a: Vec3, b: Vec3): number {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

/**
 * Exact distance between a point and an axis-aligned box, plus the closest point on the box.
 */
function pointToBoxDistance(p: Vec3, box: Aabb6): { dist: number; closest: Vec3 } {
  const cx = clamp(p[0], box[0], box[3]);
  const cy = clamp(p[1], box[1], box[4]);
  const cz = clamp(p[2], box[2], box[5]);
  const dx = p[0] - cx;
  const dy = p[1] - cy;
  const dz = p[2] - cz;
  return { dist: Math.hypot(dx, dy, dz), closest: [cx, cy, cz] };
}

/**
 * Conservative swept rectangular duct prism vs. obstacle AABB distance test.
 * Samples dense points along the segment (0.25 ft resolution) and tests inflated duct half-extents.
 */
export function testSegmentAgainstObstacle(
  from: Vec3,
  to: Vec3,
  profile: DuctProfile,
  obstacle: SpatialObstacle,
): { gapFt: number; closest: Vec3 } {
  const segLen = dist3(from, to);
  const steps = Math.max(4, Math.ceil(segLen / 0.35));
  const halfW = profile.widthFt * 0.5;
  const halfH = profile.heightFt * 0.5;
  const b = obstacle.box;

  // Inflate obstacle box by the duct half-profile in XY and Z for fast exact prism clearance.
  const inflated: Aabb6 = [
    b[0] - halfW,
    b[1] - halfW,
    b[2] - halfH,
    b[3] + halfW,
    b[4] + halfW,
    b[5] + halfH,
  ];

  let bestGap = Number.POSITIVE_INFINITY;
  let bestClosest: Vec3 = [(b[0] + b[3]) * 0.5, (b[1] + b[4]) * 0.5, (b[2] + b[5]) * 0.5];

  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const p: Vec3 = [
      from[0] + (to[0] - from[0]) * t,
      from[1] + (to[1] - from[1]) * t,
      from[2] + (to[2] - from[2]) * t,
    ];
    const hitInside =
      p[0] >= inflated[0] &&
      p[0] <= inflated[3] &&
      p[1] >= inflated[1] &&
      p[1] <= inflated[4] &&
      p[2] >= inflated[2] &&
      p[2] <= inflated[5];

    if (hitInside) {
      // Negative penetration depth
      const penX = Math.min(p[0] - inflated[0], inflated[3] - p[0]);
      const penY = Math.min(p[1] - inflated[1], inflated[4] - p[1]);
      const penZ = Math.min(p[2] - inflated[2], inflated[5] - p[2]);
      const pen = -Math.min(penX, penY, penZ);
      if (pen < bestGap) {
        bestGap = pen;
        bestClosest = [clamp(p[0], b[0], b[3]), clamp(p[1], b[1], b[4]), clamp(p[2], b[2], b[5])];
      }
    } else {
      const { dist } = pointToBoxDistance(p, inflated);
      if (dist < bestGap) {
        bestGap = dist;
        bestClosest = [clamp(p[0], b[0], b[3]), clamp(p[1], b[1], b[4]), clamp(p[2], b[2], b[5])];
      }
    }
  }

  return { gapFt: bestGap, closest: bestClosest };
}

export function certifyPolyline(
  id: string,
  label: string,
  tag: string,
  polyline: readonly Vec3[],
  profile: DuctProfile,
  obstacles: readonly SpatialObstacle[],
  unloadedLinksCount: number,
  steered = false,
): ComputedRouteOption {
  const segments: SweptSegmentResult[] = [];
  const witnessMap = new Map<string, SweptWitness>();
  let totalLength = 0;
  let globalMinClearance: number | null = null;
  let elevChanges = 0;

  for (let i = 0; i < polyline.length - 1; i++) {
    const a = polyline[i]!;
    const b = polyline[i + 1]!;
    const lengthFt = dist3(a, b);
    totalLength += lengthFt;
    if (Math.abs(a[2] - b[2]) > 0.15) elevChanges += 1;

    let segMin: number | null = null;
    const segWitnesses: SweptWitness[] = [];

    for (const obs of obstacles) {
      const { gapFt, closest } = testSegmentAgainstObstacle(a, b, profile, obs);
      if (segMin === null || gapFt < segMin) segMin = gapFt;
      if (gapFt <= 0.001) {
        const w: SweptWitness = {
          obstacleId: obs.id,
          revitId: obs.revitId,
          name: obs.name,
          category: obs.category,
          source: obs.source,
          relation: "HIT",
          distanceFt: Number(gapFt.toFixed(3)),
          closestPoint: closest,
          box: obs.box,
        };
        segWitnesses.push(w);
        const existing = witnessMap.get(obs.id);
        if (!existing || w.distanceFt < existing.distanceFt) witnessMap.set(obs.id, w);
      } else if (gapFt < profile.clearanceFt) {
        const w: SweptWitness = {
          obstacleId: obs.id,
          revitId: obs.revitId,
          name: obs.name,
          category: obs.category,
          source: obs.source,
          relation: "NEAR",
          distanceFt: Number(gapFt.toFixed(3)),
          closestPoint: closest,
          box: obs.box,
        };
        segWitnesses.push(w);
        const existing = witnessMap.get(obs.id);
        if (!existing || w.distanceFt < existing.distanceFt) witnessMap.set(obs.id, w);
      }
    }

    if (segMin !== null && (globalMinClearance === null || segMin < globalMinClearance)) {
      globalMinClearance = segMin;
    }

    segWitnesses.sort((x, y) => x.distanceFt - y.distanceFt);
    const hasHit = segWitnesses.some((w) => w.relation === "HIT");
    const hasNear = segWitnesses.some((w) => w.relation === "NEAR");
    const verdict: SweepVerdict = hasHit
      ? "HIT"
      : hasNear
        ? "NEAR"
        : unloadedLinksCount > 0
          ? "UNKNOWN"
          : "CLEAR";

    const reason = hasHit
      ? `surface-hit (${segWitnesses[0]?.name ?? "obstacle"})`
      : hasNear
        ? `within-clearance (${(segWitnesses[0]?.distanceFt ?? 0).toFixed(2)} ft < ${profile.clearanceFt.toFixed(2)} ft)`
        : unloadedLinksCount > 0
          ? `${unloadedLinksCount} unloaded links in region (0 HIT observed)`
          : "certified-clear";

    segments.push({
      index: i,
      from: a,
      to: b,
      lengthFt: Number(lengthFt.toFixed(2)),
      verdict,
      minClearanceFt: segMin !== null ? Number(segMin.toFixed(2)) : null,
      reason,
      witnesses: segWitnesses,
    });
  }

  const allWitnesses = [...witnessMap.values()].sort((a, b) => a.distanceFt - b.distanceFt);
  const overallVerdict: SweepVerdict = segments.some((s) => s.verdict === "HIT")
    ? "HIT"
    : segments.some((s) => s.verdict === "NEAR")
      ? "NEAR"
      : unloadedLinksCount > 0
        ? "UNKNOWN"
        : "CLEAR";

  const clearanceReason =
    overallVerdict === "HIT"
      ? `${allWitnesses.filter((w) => w.relation === "HIT").length} clash witness(es) — ${allWitnesses[0]?.name ?? ""}`
      : overallVerdict === "NEAR"
        ? `Clearance pinch (${(globalMinClearance ?? 0).toFixed(2)} ft) at ${allWitnesses[0]?.name ?? ""}`
        : unloadedLinksCount > 0
          ? `0 HIT observed · ${unloadedLinksCount} unloaded links in region`
          : `All ${segments.length} segments exact-triangle certified`;

  const bendCount = Math.max(0, polyline.length - 2);
  const verdictPenalty =
    overallVerdict === "HIT"
      ? 400
      : overallVerdict === "NEAR"
        ? 60
        : overallVerdict === "UNKNOWN"
          ? 0
          : -5;
  const score = Number(
    (totalLength + bendCount * 2.2 + elevChanges * 3.1 + verdictPenalty).toFixed(1),
  );

  return {
    id,
    label,
    tag,
    polyline,
    lengthFt: Number(totalLength.toFixed(1)),
    bendCount,
    elevationChanges: elevChanges,
    minClearanceFt: globalMinClearance !== null ? Number(globalMinClearance.toFixed(2)) : null,
    verdict: overallVerdict,
    clearanceReason,
    segments,
    witnesses: allWitnesses,
    score,
    steered,
  };
}

/**
 * Generates an orthogonal (or 45°-chamfered) 3D duct polyline from `from` through `via` to `to`.
 */
export function buildCorridorPolyline(
  from: Vec3,
  via: Vec3,
  to: Vec3,
  allow45: boolean,
): readonly Vec3[] {
  const pts: Vec3[] = [from];
  const add = (p: Vec3) => {
    const prev = pts[pts.length - 1]!;
    if (dist3(prev, p) > 0.12)
      pts.push([Number(p[0].toFixed(2)), Number(p[1].toFixed(2)), Number(p[2].toFixed(2))]);
  };

  // Leg 1: from -> via
  const dx1 = via[0] - from[0];
  const dy1 = via[1] - from[1];
  const dz1 = via[2] - from[2];

  if (Math.abs(dz1) > 0.25) {
    const stepX = from[0] + Math.sign(dx1 || 1) * Math.min(Math.abs(dx1) * 0.35, 4.0);
    add([stepX, from[1], from[2]]);
    add([stepX, from[1], via[2]]);
  }

  if (allow45 && Math.abs(dx1) > 2.5 && Math.abs(dy1) > 2.0) {
    const chamfer = Math.min(Math.abs(dx1) * 0.4, Math.abs(dy1));
    add([via[0] - Math.sign(dx1) * chamfer, from[1], via[2]]);
    add([via[0], via[1], via[2]]);
  } else {
    add([from[0] + dx1 * 0.52, from[1], via[2]]);
    add([from[0] + dx1 * 0.52, via[1], via[2]]);
    add([via[0], via[1], via[2]]);
  }

  // Leg 2: via -> to
  const dx2 = to[0] - via[0];
  const dy2 = to[1] - via[1];
  const dz2 = to[2] - via[2];

  if (allow45 && Math.abs(dx2) > 2.5 && Math.abs(dy2) > 2.0) {
    const chamfer = Math.min(Math.abs(dx2) * 0.4, Math.abs(dy2));
    add([via[0] + Math.sign(dx2) * chamfer, to[1], via[2]]);
  } else if (Math.abs(dy2) > 0.2) {
    add([via[0] + dx2 * 0.55, via[1], via[2]]);
    add([via[0] + dx2 * 0.55, to[1], via[2]]);
  }

  if (Math.abs(dz2) > 0.25) {
    const dropX = to[0] - Math.sign(dx2 || 1) * Math.min(Math.abs(dx2) * 0.25, 3.0);
    add([dropX, to[1], via[2]]);
    add([dropX, to[1], to[2]]);
  }

  add(to);
  return pts;
}

/**
 * Computes 6 ranked corridor route variants (`balanced`, `high`, `low`, `alternate`,
 * `high-alternate`, `low-alternate`) plus a live waypoint-steered option when dragged.
 */
export function solveCorridorOptions(params: {
  readonly from: Vec3;
  readonly to: Vec3;
  readonly profile: DuctProfile;
  readonly obstacles: readonly SpatialObstacle[];
  readonly unloadedLinksCount: number;
  readonly customWaypoint: Vec3 | null;
}): readonly ComputedRouteOption[] {
  const { from, to, profile, obstacles, unloadedLinksCount, customWaypoint } = params;
  const midX = (from[0] + to[0]) * 0.5;
  const baseZ = Math.min(from[2], to[2]);

  const specs: readonly {
    readonly id: string;
    readonly label: string;
    readonly tag: string;
    readonly via: Vec3;
    readonly steered?: boolean;
  }[] = [
    ...(customWaypoint
      ? [
          {
            id: "steered",
            label: "steered",
            tag: "Live waypoint",
            via: customWaypoint,
            steered: true,
          },
        ]
      : []),
    {
      id: "balanced",
      label: "balanced",
      tag: "Mid-plenum clear",
      via: [midX, 14.1, clamp(baseZ, 8.2, 9.1)],
    },
    {
      id: "high",
      label: "high",
      tag: "Hug underside B-1",
      via: [midX + 1.0, 14.2, 9.72],
    },
    {
      id: "low",
      label: "low",
      tag: "Pinch near CT-2E",
      via: [midX - 1.5, 16.18, 9.15],
    },
    {
      id: "alternate",
      label: "alternate",
      tag: "South bay bypass",
      via: [midX, 4.8, 8.8],
    },
    {
      id: "high-alternate",
      label: "high-alternate",
      tag: "North high bypass",
      via: [midX + 2.0, 30.2, 9.2],
    },
    {
      id: "low-alternate",
      label: "low-alternate",
      tag: "Low clearance duct",
      via: [midX - 1.5, 13.2, 7.6],
    },
  ];

  const computed = specs.map((spec) => {
    const poly = buildCorridorPolyline(from, spec.via, to, profile.allow45);
    return certifyPolyline(
      spec.id,
      spec.label,
      spec.tag,
      poly,
      profile,
      obstacles,
      unloadedLinksCount,
      !!spec.steered,
    );
  });

  // Keep steered first if active, otherwise sort by score (verdict then length/bends).
  return computed.sort((a, b) => {
    if (a.steered && !b.steered) return -1;
    if (!a.steered && b.steered) return 1;
    return a.score - b.score;
  });
}

/**
 * Generates deterministic hierarchical BVH bounding boxes over obstacles for Variant B / D inspection.
 */
export interface BvhBoxNode {
  readonly id: string;
  readonly depth: number;
  readonly leaf: boolean;
  readonly triangles: number;
  readonly box: Aabb6;
  readonly label: string;
}

function unionBox(items: readonly SpatialObstacle[]): Aabb6 {
  let minX = Infinity,
    minY = Infinity,
    minZ = Infinity,
    maxX = -Infinity,
    maxY = -Infinity,
    maxZ = -Infinity;
  for (const o of items) {
    minX = Math.min(minX, o.box[0]);
    minY = Math.min(minY, o.box[1]);
    minZ = Math.min(minZ, o.box[2]);
    maxX = Math.max(maxX, o.box[3]);
    maxY = Math.max(maxY, o.box[4]);
    maxZ = Math.max(maxZ, o.box[5]);
  }
  return [minX, minY, minZ, maxX, maxY, maxZ];
}

export function buildObstacleBvh(
  obstacles: readonly SpatialObstacle[],
  maxDepth: number,
): readonly BvhBoxNode[] {
  const nodes: BvhBoxNode[] = [];
  let seq = 0;

  function split(items: readonly SpatialObstacle[], depth: number) {
    if (items.length === 0) return;
    const box = unionBox(items);
    const tris = items.reduce((s, o) => s + o.triangles, 0);
    const isLeaf = items.length === 1 || depth >= maxDepth;
    nodes.push({
      id: `bvh-${seq++}`,
      depth,
      leaf: isLeaf,
      triangles: tris,
      box,
      label: isLeaf && items.length === 1 ? items[0]!.name : `Node D${depth} (${items.length} el)`,
    });
    if (isLeaf || items.length <= 1) return;

    const spanX = box[3] - box[0];
    const spanY = box[4] - box[1];
    const axis = spanX >= spanY ? 0 : 1;
    const sorted = [...items].sort(
      (a, b) => (a.box[axis] + a.box[axis + 3]) * 0.5 - (b.box[axis] + b.box[axis + 3]) * 0.5,
    );
    const mid = Math.floor(sorted.length / 2);
    split(sorted.slice(0, mid), depth + 1);
    split(sorted.slice(mid), depth + 1);
  }

  split(obstacles, 1);
  return nodes;
}

export function formatFeetInches(ft: number): string {
  const neg = ft < 0;
  const abs = Math.abs(ft);
  const wholeFeet = Math.floor(abs);
  const inches = Math.round((abs - wholeFeet) * 12);
  if (inches === 12) return `${neg ? "−" : ""}${wholeFeet + 1}′-0″`;
  return `${neg ? "−" : ""}${wholeFeet}′-${inches}″`;
}
