/**
 * Boundary 1's spatial query in pure TS: a binned-SAH BVH (16 bins on the widest centroid axis, up to 8 triangles per
 * leaf, median fallback, like Pe.Space Bvh.cs) and exact nearest-triangle-to-segment search ported line for line from
 * Pe.Space Distances.cs (Geom.SegmentTriangle: Moller-Trumbore pierce, Ericson point-triangle, segment-segment).
 * Typed arrays only, so it runs unchanged in Node, a browser tab, or a worker.
 */
export interface Plenum { tris: Float64Array; prims: Int32Array; queries: Float64Array; radius: number; triCount: number; queryCount: number }

export function decodePlenum(buf: Uint8Array): Plenum {
  const v = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  if (v.getUint32(0, true) !== 0x314e4c50) throw new Error("not a PLN1 plenum");
  const n = v.getInt32(4, true), m = v.getInt32(8, true), radius = v.getFloat64(12, true);
  let o = 20;
  const tris = new Float64Array(n * 9);
  for (let i = 0; i < tris.length; i++, o += 8) tris[i] = v.getFloat64(o, true);
  const prims = new Int32Array(n);
  for (let i = 0; i < n; i++, o += 4) prims[i] = v.getInt32(o, true);
  const queries = new Float64Array(m * 6);
  for (let i = 0; i < queries.length; i++, o += 8) queries[i] = v.getFloat64(o, true);
  return { tris, prims, queries, radius, triCount: n, queryCount: m };
}

const LEAF = 8, BINS = 16;
export interface Bvh { tris: Float64Array; order: Int32Array; nmin: Float64Array; nmax: Float64Array; start: Int32Array; count: Int32Array; right: Int32Array; used: number }

export function buildBvh(tris: Float64Array): Bvh {
  const n = tris.length / 9;
  const bmin = new Float64Array(n * 3), bmax = new Float64Array(n * 3), cen = new Float64Array(n * 3);
  for (let i = 0; i < n; i++) for (let a = 0; a < 3; a++) {
    const x = tris[i * 9 + a]!, y = tris[i * 9 + 3 + a]!, z = tris[i * 9 + 6 + a]!;
    bmin[i * 3 + a] = Math.min(x, y, z); bmax[i * 3 + a] = Math.max(x, y, z); cen[i * 3 + a] = (x + y + z) / 3;
  }
  const order = new Int32Array(n).map((_, i) => i);
  const cap = Math.max(1, 2 * Math.ceil(n / 1) );
  const nmin = new Float64Array(cap * 3), nmax = new Float64Array(cap * 3);
  const start = new Int32Array(cap), count = new Int32Array(cap), right = new Int32Array(cap);
  let used = 0;
  const bounds = (node: number, s: number, c: number) => {
    let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
    for (let k = s; k < s + c; k++) { const t = order[k]! * 3;
      if (bmin[t]! < x0) x0 = bmin[t]!; if (bmin[t + 1]! < y0) y0 = bmin[t + 1]!; if (bmin[t + 2]! < z0) z0 = bmin[t + 2]!;
      if (bmax[t]! > x1) x1 = bmax[t]!; if (bmax[t + 1]! > y1) y1 = bmax[t + 1]!; if (bmax[t + 2]! > z1) z1 = bmax[t + 2]!; }
    nmin[node * 3] = x0; nmin[node * 3 + 1] = y0; nmin[node * 3 + 2] = z0; nmax[node * 3] = x1; nmax[node * 3 + 1] = y1; nmax[node * 3 + 2] = z1;
  };
  const area = (dx: number, dy: number, dz: number) => (dx < 0 ? 0 : dx * dy + dy * dz + dz * dx);
  const split = (s: number, c: number): number => {
    const node = used++;
    bounds(node, s, c);
    if (c <= LEAF) { start[node] = s; count[node] = c; return node; }
    let lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
    for (let k = s; k < s + c; k++) for (let a = 0; a < 3; a++) { const v = cen[order[k]! * 3 + a]!; if (v < lo[a]!) lo[a] = v; if (v > hi[a]!) hi[a] = v; }
    let axis = 0; for (let a = 1; a < 3; a++) if (hi[a]! - lo[a]! > hi[axis]! - lo[axis]!) axis = a;
    const ext = hi[axis]! - lo[axis]!;
    let mid = -1;
    if (ext > 1e-12) {
      const bc = new Int32Array(BINS), bb = new Float64Array(BINS * 6).fill(0);
      for (let b = 0; b < BINS; b++) { bb[b * 6] = bb[b * 6 + 1] = bb[b * 6 + 2] = Infinity; bb[b * 6 + 3] = bb[b * 6 + 4] = bb[b * 6 + 5] = -Infinity; }
      const binOf = (t: number) => Math.min(BINS - 1, Math.floor(((cen[t * 3 + axis]! - lo[axis]!) / ext) * BINS));
      for (let k = s; k < s + c; k++) { const t = order[k]!, b = binOf(t); bc[b]!++;
        for (let a = 0; a < 3; a++) { bb[b * 6 + a] = Math.min(bb[b * 6 + a]!, bmin[t * 3 + a]!); bb[b * 6 + 3 + a] = Math.max(bb[b * 6 + 3 + a]!, bmax[t * 3 + a]!); } }
      let best = Infinity, bestSplit = -1;
      for (let sp = 1; sp < BINS; sp++) {
        let cl = 0, cr = 0; const l = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity], r = [...l];
        for (let b = 0; b < BINS; b++) { const into = b < sp ? l : r; if (b < sp) cl += bc[b]!; else cr += bc[b]!;
          if (!bc[b]) continue; for (let a = 0; a < 3; a++) { into[a] = Math.min(into[a]!, bb[b * 6 + a]!); into[3 + a] = Math.max(into[3 + a]!, bb[b * 6 + 3 + a]!); } }
        if (!cl || !cr) continue;
        const cost = cl * area(l[3]! - l[0]!, l[4]! - l[1]!, l[5]! - l[2]!) + cr * area(r[3]! - r[0]!, r[4]! - r[1]!, r[5]! - r[2]!);
        if (cost < best) { best = cost; bestSplit = sp; }
      }
      if (bestSplit > 0) {
        let i = s, j = s + c - 1;
        while (i <= j) { if (binOf(order[i]!) < bestSplit) i++; else { const t = order[i]!; order[i] = order[j]!; order[j] = t; j--; } }
        mid = i;
      }
    }
    if (mid <= s || mid >= s + c) { // median fallback where centroids collapse
      const sub = Array.from(order.subarray(s, s + c)).sort((p, q) => cen[p * 3 + axis]! - cen[q * 3 + axis]! || p - q);
      order.set(sub, s); mid = s + (c >> 1);
    }
    count[node] = 0;
    split(s, mid - s);
    right[node] = split(mid, s + c - mid);
    return node;
  };
  if (n) split(0, n);
  return { tris, order, nmin, nmax, start, count, right, used };
}

// ---- Pe.Space Distances.cs Geom, ported ----
let cx = 0, cy = 0, cz = 0; // closest point out-params
const done = (px: number, py: number, pz: number, qx: number, qy: number, qz: number) => {
  cx = qx; cy = qy; cz = qz; const dx = px - qx, dy = py - qy, dz = pz - qz; return Math.sqrt(dx * dx + dy * dy + dz * dz);
};
function pointTriangle(px: number, py: number, pz: number, ax: number, ay: number, az: number, bx: number, by: number, bz: number, qx: number, qy: number, qz: number): number {
  const abx = bx - ax, aby = by - ay, abz = bz - az, acx = qx - ax, acy = qy - ay, acz = qz - az;
  const apx = px - ax, apy = py - ay, apz = pz - az;
  const d1 = abx * apx + aby * apy + abz * apz, d2 = acx * apx + acy * apy + acz * apz;
  if (d1 <= 0 && d2 <= 0) return done(px, py, pz, ax, ay, az);
  const bpx = px - bx, bpy = py - by, bpz = pz - bz;
  const d3 = abx * bpx + aby * bpy + abz * bpz, d4 = acx * bpx + acy * bpy + acz * bpz;
  if (d3 >= 0 && d4 <= d3) return done(px, py, pz, bx, by, bz);
  const vc = d1 * d4 - d3 * d2;
  if (vc <= 0 && d1 >= 0 && d3 <= 0) { const w = d1 / (d1 - d3); return done(px, py, pz, ax + w * abx, ay + w * aby, az + w * abz); }
  const cpx = px - qx, cpy = py - qy, cpz = pz - qz;
  const d5 = abx * cpx + aby * cpy + abz * cpz, d6 = acx * cpx + acy * cpy + acz * cpz;
  if (d6 >= 0 && d5 <= d6) return done(px, py, pz, qx, qy, qz);
  const vb = d5 * d2 - d1 * d6;
  if (vb <= 0 && d2 >= 0 && d6 <= 0) { const w = d2 / (d2 - d6); return done(px, py, pz, ax + w * acx, ay + w * acy, az + w * acz); }
  const va = d3 * d6 - d5 * d4;
  if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) { const w = (d4 - d3) / (d4 - d3 + (d5 - d6)); return done(px, py, pz, bx + w * (qx - bx), by + w * (qy - by), bz + w * (qz - bz)); }
  const denom = 1 / (va + vb + vc), s = vb * denom, t = vc * denom;
  return done(px, py, pz, ax + abx * s + acx * t, ay + aby * s + acy * t, az + abz * s + acz * t);
}
const clamp = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);
function segmentSegment(p1x: number, p1y: number, p1z: number, q1x: number, q1y: number, q1z: number, p2x: number, p2y: number, p2z: number, q2x: number, q2y: number, q2z: number): number {
  const dx1 = q1x - p1x, dy1 = q1y - p1y, dz1 = q1z - p1z, dx2 = q2x - p2x, dy2 = q2y - p2y, dz2 = q2z - p2z;
  const rx = p1x - p2x, ry = p1y - p2y, rz = p1z - p2z;
  const a = dx1 * dx1 + dy1 * dy1 + dz1 * dz1, e = dx2 * dx2 + dy2 * dy2 + dz2 * dz2, f = dx2 * rx + dy2 * ry + dz2 * rz;
  let s: number, t: number;
  if (a <= 1e-18 && e <= 1e-18) { s = 0; t = 0; }
  else if (a <= 1e-18) { s = 0; t = clamp(f / e); }
  else {
    const c = dx1 * rx + dy1 * ry + dz1 * rz;
    if (e <= 1e-18) { t = 0; s = clamp(-c / a); }
    else {
      const b = dx1 * dx2 + dy1 * dy2 + dz1 * dz2, denom = a * e - b * b;
      s = denom > 1e-18 ? clamp((b * f - c * e) / denom) : 0;
      t = (b * s + f) / e;
      if (t < 0) { t = 0; s = clamp(-c / a); } else if (t > 1) { t = 1; s = clamp((b - c) / a); }
    }
  }
  const c1x = p1x + dx1 * s, c1y = p1y + dy1 * s, c1z = p1z + dz1 * s, c2x = p2x + dx2 * t, c2y = p2y + dy2 * t, c2z = p2z + dz2 * t;
  cx = c2x; cy = c2y; cz = c2z;
  const ddx = c1x - c2x, ddy = c1y - c2y, ddz = c1z - c2z;
  return Math.sqrt(ddx * ddx + ddy * ddy + ddz * ddz);
}
function pierces(p0x: number, p0y: number, p0z: number, p1x: number, p1y: number, p1z: number, ax: number, ay: number, az: number, bx: number, by: number, bz: number, qx: number, qy: number, qz: number): boolean {
  const dx = p1x - p0x, dy = p1y - p0y, dz = p1z - p0z;
  const e1x = bx - ax, e1y = by - ay, e1z = bz - az, e2x = qx - ax, e2y = qy - ay, e2z = qz - az;
  const hx = dy * e2z - dz * e2y, hy = dz * e2x - dx * e2z, hz = dx * e2y - dy * e2x;
  const det = e1x * hx + e1y * hy + e1z * hz;
  if (Math.abs(det) < 1e-14) return false;
  const inv = 1 / det, sx = p0x - ax, sy = p0y - ay, sz = p0z - az;
  const u = inv * (sx * hx + sy * hy + sz * hz);
  if (u < 0 || u > 1) return false;
  const qqx = sy * e1z - sz * e1y, qqy = sz * e1x - sx * e1z, qqz = sx * e1y - sy * e1x;
  const v = inv * (dx * qqx + dy * qqy + dz * qqz);
  if (v < 0 || u + v > 1) return false;
  const s = inv * (e2x * qqx + e2y * qqy + e2z * qqz);
  if (s < 0 || s > 1) return false;
  cx = p0x + s * dx; cy = p0y + s * dy; cz = p0z + s * dz;
  return true;
}
export function segmentTriangle(p: Float64Array, q: number, t: Float64Array, k: number): number {
  const [p0x, p0y, p0z, p1x, p1y, p1z] = [p[q]!, p[q + 1]!, p[q + 2]!, p[q + 3]!, p[q + 4]!, p[q + 5]!];
  const ax = t[k]!, ay = t[k + 1]!, az = t[k + 2]!, bx = t[k + 3]!, by = t[k + 4]!, bz = t[k + 5]!, qx = t[k + 6]!, qy = t[k + 7]!, qz = t[k + 8]!;
  if (pierces(p0x, p0y, p0z, p1x, p1y, p1z, ax, ay, az, bx, by, bz, qx, qy, qz)) return 0;
  let d = pointTriangle(p0x, p0y, p0z, ax, ay, az, bx, by, bz, qx, qy, qz);
  const d1 = pointTriangle(p1x, p1y, p1z, ax, ay, az, bx, by, bz, qx, qy, qz);
  if (d1 < d) d = d1;
  for (const [ux, uy, uz, vx, vy, vz] of [[ax, ay, az, bx, by, bz], [bx, by, bz, qx, qy, qz], [qx, qy, qz, ax, ay, az]] as const) {
    const e = segmentSegment(p0x, p0y, p0z, p1x, p1y, p1z, ux, uy, uz, vx, vy, vz);
    if (e < d) d = e;
  }
  return d;
}

/** Bvh.ClosestToSegment: nearest triangle under the radius; -1 when none. Returns [triIndex, distance, examined]. */
export function closestToSegment(b: Bvh, q: Float64Array, qi: number, radius: number): [number, number, number] {
  let distance = radius, best = -1, examined = 0;
  if (!b.used) return [-1, radius, 0];
  const sx0 = Math.min(q[qi]!, q[qi + 3]!), sy0 = Math.min(q[qi + 1]!, q[qi + 4]!), sz0 = Math.min(q[qi + 2]!, q[qi + 5]!);
  const sx1 = Math.max(q[qi]!, q[qi + 3]!), sy1 = Math.max(q[qi + 1]!, q[qi + 4]!), sz1 = Math.max(q[qi + 2]!, q[qi + 5]!);
  const stack = new Int32Array(128); let pending = 0; stack[pending++] = 0;
  const gap2 = (i: number) => {
    const gx = Math.max(0, b.nmin[i * 3]! - sx1, sx0 - b.nmax[i * 3]!), gy = Math.max(0, b.nmin[i * 3 + 1]! - sy1, sy0 - b.nmax[i * 3 + 1]!), gz = Math.max(0, b.nmin[i * 3 + 2]! - sz1, sz0 - b.nmax[i * 3 + 2]!);
    return gx * gx + gy * gy + gz * gz;
  };
  while (pending > 0) {
    const i = stack[--pending]!, r = distance;
    if (b.nmax[i * 3]! < sx0 - r || b.nmin[i * 3]! > sx1 + r || b.nmax[i * 3 + 1]! < sy0 - r || b.nmin[i * 3 + 1]! > sy1 + r || b.nmax[i * 3 + 2]! < sz0 - r || b.nmin[i * 3 + 2]! > sz1 + r) continue;
    if (b.count[i]! > 0) {
      for (let k = b.start[i]!; k < b.start[i]! + b.count[i]!; k++) {
        const t = b.order[k]!; examined++;
        const d = segmentTriangle(q, qi, b.tris, t * 9);
        if (d >= distance) continue;
        distance = d; best = t;
      }
      continue;
    }
    const left = i + 1, rgt = b.right[i]!;
    if (gap2(left) <= gap2(rgt)) { stack[pending++] = rgt; stack[pending++] = left; } else { stack[pending++] = left; stack[pending++] = rgt; }
  }
  return [best, best < 0 ? radius : distance, examined];
}

export async function digest(prim: Int32Array, dist: Float64Array): Promise<string> {
  let s = "";
  for (let i = 0; i < prim.length; i++) s += `${prim[i]}:${dist[i]!.toFixed(9)};`;
  const h = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(h)].map((x) => x.toString(16).padStart(2, "0")).join("").slice(0, 16);
}

export async function queryAll(p: Plenum, bvh: Bvh) {
  const t0 = performance.now();
  const prim = new Int32Array(p.queryCount), dist = new Float64Array(p.queryCount);
  let examined = 0, hits = 0;
  for (let i = 0; i < p.queryCount; i++) {
    const [t, d, ex] = closestToSegment(bvh, p.queries, i * 6, p.radius);
    examined += ex; prim[i] = t < 0 ? -1 : p.prims[t]!; dist[i] = d; if (t >= 0) hits++;
  }
  return { queryMs: performance.now() - t0, examined, hits, prim, dist, digest: await digest(prim, dist) };
}
