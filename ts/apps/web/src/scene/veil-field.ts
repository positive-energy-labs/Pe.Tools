import * as THREE from "three";
import type { SceneMeshes } from "@pe/web-kernel/scene/types";
import { instancePositions } from "@pe/web-kernel/scene/primitives";

export const VEIL_REACH_FT = 64;
const MAX_CELLS = 2 ** 21;
const MAX_AXIS = 256;
const MIN_CELL_FT = 0.5;

export function falloff(d: number, nearFt: number, farFt: number, curve: number): number {
  const s = Math.min(1, Math.max(0, (d - nearFt) / Math.max(farFt - nearFt, 1e-3)));
  return (1 - s) ** curve;
}

export type VeilField = {
  data: Uint8Array;
  dims: readonly [number, number, number];
  min: readonly [number, number, number];
  cellFt: number;
};

export function veilDistance(field: VeilField, point: readonly number[]): number {
  const at = field.dims.map((n, axis) =>
    Math.max(0, Math.min(n - 1, (point[axis]! - field.min[axis]!) / field.cellFt - 0.5)),
  );
  const [nx, ny] = field.dims;
  let encoded = 0;
  for (let k = 0; k < 8; k++) {
    const indices = at.map((v, axis) =>
      Math.min(field.dims[axis]! - 1, Math.floor(v) + ((k >> axis) & 1)),
    );
    const weight = at.reduce(
      (w, v, axis) => w * ((k >> axis) & 1 ? v - Math.floor(v) : 1 - (v - Math.floor(v))),
      1,
    );
    encoded += field.data[indices[0]! + nx * (indices[1]! + ny * indices[2]!)]! * weight;
  }
  return Math.max(0, (encoded / 255) * (VEIL_REACH_FT + field.cellFt) - field.cellFt);
}

const BIG = 1e12;
function edt1d(f: Float64Array, n: number, d: Float64Array, v: Int32Array, z: Float64Array) {
  let k = 0;
  v[0] = 0;
  z[0] = -Infinity;
  z[1] = Infinity;
  for (let q = 1; q < n; q++) {
    let s = (f[q]! + q * q - (f[v[k]!]! + v[k]! * v[k]!)) / (2 * q - 2 * v[k]!);
    while (s <= z[k]!) {
      k--;
      s = (f[q]! + q * q - (f[v[k]!]! + v[k]! * v[k]!)) / (2 * q - 2 * v[k]!);
    }
    k++;
    v[k] = q;
    z[k] = s;
    z[k + 1] = Infinity;
  }
  k = 0;
  for (let q = 0; q < n; q++) {
    while (z[k + 1]! < q) k++;
    d[q] = (q - v[k]!) ** 2 + f[v[k]!]!;
  }
}

export function bakeVeil(meshes: SceneMeshes, isSubject: (index: number) => boolean): VeilField {
  const bounds = meshes.bounds;
  const span = [
    bounds.maxX - bounds.minX,
    bounds.maxY - bounds.minY,
    bounds.maxZ - bounds.minZ,
  ].map((s) => Math.max(s, 1e-3));
  let cellFt = Math.max(MIN_CELL_FT, Math.max(...span) / MAX_AXIS);
  const dimensions = () =>
    span.map((s) => Math.max(1, Math.ceil(s / cellFt))) as [number, number, number];
  let dims = dimensions();
  while (dims[0] * dims[1] * dims[2] > MAX_CELLS) {
    cellFt *= 1.05;
    dims = dimensions();
  }
  const [nx, ny, nz] = dims;
  const sq = new Float64Array(nx * ny * nz).fill(BIG);
  const min = [bounds.minX, bounds.minY, bounds.minZ] as const;
  const cellOf = (x: number, y: number, z: number) => {
    const i = Math.min(nx - 1, Math.max(0, Math.floor((x - min[0]) / cellFt)));
    const j = Math.min(ny - 1, Math.max(0, Math.floor((y - min[1]) / cellFt)));
    const k = Math.min(nz - 1, Math.max(0, Math.floor((z - min[2]) / cellFt)));
    return i + nx * (j + ny * k);
  };
  const a = new THREE.Vector3(),
    b = new THREE.Vector3(),
    c = new THREE.Vector3();
  const edge = new THREE.Vector3(),
    temp = new THREE.Vector3();
  const left = new THREE.Vector3(),
    right = new THREE.Vector3();
  let seeded = false;
  meshes.instances.forEach((instance, index) => {
    if (!isSubject(index)) return;
    seeded = true;
    const p = instancePositions(meshes, instance);
    for (let t = 0; t + 9 <= p.length; t += 9) {
      a.fromArray(p, t);
      b.fromArray(p, t + 3);
      c.fromArray(p, t + 6);
      if (
        b.distanceToSquared(c) > a.distanceToSquared(b) &&
        b.distanceToSquared(c) > a.distanceToSquared(c)
      ) {
        temp.copy(a);
        a.copy(c);
        c.copy(temp);
      } else if (a.distanceToSquared(c) > a.distanceToSquared(b)) {
        temp.copy(b);
        b.copy(c);
        c.copy(temp);
      }
      edge.subVectors(b, a);
      temp.subVectors(c, a);
      const height = temp.addScaledVector(edge, -temp.dot(edge) / (edge.lengthSq() || 1)).length();
      const rows = Math.max(1, Math.ceil(height / (cellFt / 2)));
      for (let row = 0; row <= rows; row++) {
        left.lerpVectors(a, c, row / rows);
        right.lerpVectors(b, c, row / rows);
        const columns = Math.max(1, Math.ceil(left.distanceTo(right) / (cellFt / 2)));
        for (let col = 0; col <= columns; col++) {
          temp.lerpVectors(left, right, col / columns);
          sq[cellOf(temp.x, temp.y, temp.z)] = 0;
        }
      }
    }
  });
  if (!seeded) sq.fill(BIG);
  else {
    const longest = Math.max(nx, ny, nz);
    const f = new Float64Array(longest),
      d = new Float64Array(longest);
    const v = new Int32Array(longest),
      z = new Float64Array(longest + 1);
    const pass = (n: number, count: number, at: (line: number, q: number) => number) => {
      for (let line = 0; line < count; line++) {
        for (let q = 0; q < n; q++) f[q] = sq[at(line, q)]!;
        edt1d(f, n, d, v, z);
        for (let q = 0; q < n; q++) sq[at(line, q)] = d[q]!;
      }
    };
    pass(nx, ny * nz, (line, q) => q + nx * line);
    pass(ny, nx * nz, (line, q) => (line % nx) + nx * (q + ny * Math.floor(line / nx)));
    pass(nz, nx * ny, (line, q) => line + nx * ny * q);
  }
  const data = new Uint8Array(sq.length);
  for (let i = 0; i < sq.length; i++)
    data[i] = Math.min(
      255,
      Math.round(((Math.sqrt(sq[i]!) * cellFt) / (VEIL_REACH_FT + cellFt)) * 255),
    );
  return { data, dims, min, cellFt };
}
