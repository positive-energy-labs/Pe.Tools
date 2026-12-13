import { SceneMeshes, type Bounds, type SceneInstance } from "@pe/web-kernel/scene/types";
import { bakeVeil, type VeilField } from "./veil-field";

export type PreparationInput = {
  positions: Float32Array;
  bounds: Bounds;
  instances: readonly SceneInstance[];
  cuts: SceneMeshes["cuts"];
  subjects: boolean[];
};
export type PreparedGeometry = {
  positions: Float32Array;
  normals: Float32Array;
  continuation: Float32Array;
  boxes: (number[] | null)[];
  spheres: (number[] | null)[];
  field: VeilField;
};

/** Faces meeting within this angle shade as one curved surface; a sharper fold stays crisp. */
const CREASE_COS = Math.cos((40 * Math.PI) / 180);
/** Tessellators repeat a shared corner bit-exactly, so 1/2048 ft only absorbs float noise. */
const WELD = 2048;
/** A point shared by more corners than this is a degenerate fan: it keeps its flat normals. */
const MAX_FAN = 96;

const cornerAngle = (dot: number, lengths: number) =>
  lengths > 0 ? Math.acos(Math.max(-1, Math.min(1, dot / lengths))) : 0;

/** Per-element scratch, grown to the largest element and reused: no allocation per element. */
function creaseScratch() {
  let face = new Float32Array(0),
    weight = new Float32Array(0),
    cell = new Int32Array(0),
    next = new Int32Array(0),
    head = new Int32Array(0);
  return (corners: number) => {
    if (weight.length < corners) {
      face = new Float32Array(corners);
      weight = new Float32Array(corners);
      cell = new Int32Array(corners * 3);
      next = new Int32Array(corners);
    }
    let buckets = 16;
    while (buckets < corners * 2) buckets *= 2;
    if (head.length < buckets) head = new Int32Array(buckets);
    head.fill(-1, 0, buckets);
    return { face, weight, cell, next, head, mask: buckets - 1 };
  };
}

/**
 * Crease-split smooth normals for one unindexed element (three corners per triangle). Corners at
 * one welded point share a spatial-hash bucket; each averages the angle-weighted normals of the
 * faces there within the crease angle of its own. Linear in corners: a bucket holds one point's
 * fan, and a fan past `MAX_FAN` keeps flat normals rather than run a quadratic average.
 */
function creaseNormals(
  p: Float32Array,
  out: Float32Array,
  scratch: ReturnType<typeof creaseScratch>,
) {
  const corners = p.length / 3;
  const { face, weight, cell, next, head, mask } = scratch(corners);
  for (let t = 0; t < corners; t += 3) {
    const a = t * 3,
      b = a + 3,
      c = a + 6;
    const abx = p[b]! - p[a]!,
      aby = p[b + 1]! - p[a + 1]!,
      abz = p[b + 2]! - p[a + 2]!;
    const acx = p[c]! - p[a]!,
      acy = p[c + 1]! - p[a + 1]!,
      acz = p[c + 2]! - p[a + 2]!;
    const bcx = acx - abx,
      bcy = acy - aby,
      bcz = acz - abz;
    let nx = aby * acz - abz * acy,
      ny = abz * acx - abx * acz,
      nz = abx * acy - aby * acx;
    const area = Math.hypot(nx, ny, nz);
    if (area > 0) {
      nx /= area;
      ny /= area;
      nz /= area;
    }
    const ab = Math.hypot(abx, aby, abz),
      ac = Math.hypot(acx, acy, acz),
      bc = Math.hypot(bcx, bcy, bcz);
    // The corner angle weights each face, so how a quad was split never tilts its normal.
    const flat = area > 0 ? 1 : 0;
    weight[t] = flat * cornerAngle(abx * acx + aby * acy + abz * acz, ab * ac);
    weight[t + 1] = flat * cornerAngle(-(abx * bcx + aby * bcy + abz * bcz), ab * bc);
    weight[t + 2] = flat * cornerAngle(acx * bcx + acy * bcy + acz * bcz, ac * bc);
    face[t] = nx;
    face[t + 1] = ny;
    face[t + 2] = nz;
  }
  for (let v = 0; v < corners; v++) {
    const x = (cell[v * 3] = Math.round(p[v * 3]! * WELD)),
      y = (cell[v * 3 + 1] = Math.round(p[v * 3 + 1]! * WELD)),
      z = (cell[v * 3 + 2] = Math.round(p[v * 3 + 2]! * WELD));
    const bucket =
      (Math.imul(x, 73856093) ^ Math.imul(y, 19349663) ^ Math.imul(z, 83492791)) & mask;
    next[v] = head[bucket]!;
    head[bucket] = v;
  }
  for (let v = 0; v < corners; v++) {
    const own = v - (v % 3);
    const fx = face[own]!,
      fy = face[own + 1]!,
      fz = face[own + 2]!;
    const x = cell[v * 3]!,
      y = cell[v * 3 + 1]!,
      z = cell[v * 3 + 2]!;
    const bucket =
      (Math.imul(x, 73856093) ^ Math.imul(y, 19349663) ^ Math.imul(z, 83492791)) & mask;
    let nx = 0,
      ny = 0,
      nz = 0,
      fan = 0;
    for (let u = head[bucket]!; u !== -1; u = next[u]!) {
      if (cell[u * 3] !== x || cell[u * 3 + 1] !== y || cell[u * 3 + 2] !== z) continue;
      if (++fan > MAX_FAN) break;
      const other = u - (u % 3);
      const ox = face[other]!,
        oy = face[other + 1]!,
        oz = face[other + 2]!;
      if (ox * fx + oy * fy + oz * fz < CREASE_COS) continue;
      const w = weight[u]!;
      nx += ox * w;
      ny += oy * w;
      nz += oz * w;
    }
    const length = fan > MAX_FAN ? 0 : Math.hypot(nx, ny, nz);
    out[v * 3] = length > 0 ? nx / length : fx;
    out[v * 3 + 1] = length > 0 ? ny / length : fy;
    out[v * 3 + 2] = length > 0 ? nz / length : fz;
  }
}

/** The drawn coordinates (bounds-centred float32), their normals and bounds, away from the input thread. */
export function prepareGeometry(input: PreparationInput): PreparedGeometry {
  const meshes = new SceneMeshes(input.positions, input.bounds, input.instances, input.cuts);
  const b = input.bounds;
  const ox = (b.minX + b.maxX) / 2,
    oy = (b.minY + b.maxY) / 2,
    oz = (b.minZ + b.maxZ) / 2;
  const positions = input.positions.slice();
  const normals = new Float32Array(positions.length);
  const continuation = new Float32Array(positions.length / 3).fill(1e6);
  const boxes: (number[] | null)[] = [],
    spheres: (number[] | null)[] = [];
  const scratch = creaseScratch();
  for (const instance of input.instances) {
    if (instance.primitive) {
      // Native bounds and shared templates are sufficient. Context can contain 118k proxies.
      boxes.push(null);
      spheres.push(null);
      continue;
    }
    const start = instance.firstVertex * 3,
      end = start + instance.vertexCount * 3;
    const vertices = positions.subarray(start, end);
    let minX = Infinity,
      minY = Infinity,
      minZ = Infinity,
      maxX = -Infinity,
      maxY = -Infinity,
      maxZ = -Infinity;
    for (let n = 0; n < vertices.length; n += 3) {
      vertices[n] = vertices[n]! - ox;
      vertices[n + 1] = vertices[n + 1]! - oy;
      vertices[n + 2] = vertices[n + 2]! - oz;
      // Read back the stored float32: the bounds must hold the drawn coordinate, not the double.
      const x = vertices[n]!,
        y = vertices[n + 1]!,
        z = vertices[n + 2]!;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      if (z < minZ) minZ = z;
      if (z > maxZ) maxZ = z;
    }
    creaseNormals(vertices, normals.subarray(start, end), scratch);
    const cx = (minX + maxX) / 2,
      cy = (minY + maxY) / 2,
      cz = (minZ + maxZ) / 2;
    let radius = 0;
    for (let n = 0; n < vertices.length; n += 3) {
      const dx = vertices[n]! - cx,
        dy = vertices[n + 1]! - cy,
        dz = vertices[n + 2]! - cz;
      const distSq = dx * dx + dy * dy + dz * dz;
      if (distSq > radius) radius = distSq;
    }
    boxes.push(vertices.length ? [minX, minY, minZ, maxX, maxY, maxZ] : [0, 0, 0, 0, 0, 0]);
    spheres.push(vertices.length ? [cx, cy, cz, Math.sqrt(radius)] : [0, 0, 0, 0]);
    const cuts = instance.revitId === null ? undefined : input.cuts.get(instance.revitId);
    if (cuts) {
      for (const cut of cuts) {
        const ax = cut.at[0]!,
          ay = cut.at[1]!,
          az = cut.at[2]!;
        const nx = ax - cut.from[0]!,
          ny = ay - cut.from[1]!,
          nz = az - cut.from[2]!;
        const length = Math.hypot(nx, ny, nz) || 1;
        for (let n = instance.firstVertex; n < instance.firstVertex + instance.vertexCount; n++) {
          const base = n * 3;
          const along =
            ((input.positions[base]! - ax) * nx +
              (input.positions[base + 1]! - ay) * ny +
              (input.positions[base + 2]! - az) * nz) /
            length;
          continuation[n] = Math.min(continuation[n]!, Math.abs(along));
        }
      }
    }
  }
  return {
    positions,
    normals,
    continuation,
    boxes,
    spheres,
    field: input.instances.length
      ? bakeVeil(meshes, (i) => input.subjects[i]!)
      : { data: new Uint8Array([255]), dims: [1, 1, 1], min: [0, 0, 0], cellFt: 1 },
  };
}
