import * as THREE from "three";
import type { Mark, Vec3 } from "@pe/host-contracts/agent/slots";
import { inkOf } from "@pe/web-kernel/scene/ink";
import { markFrame, markLines } from "@pe/web-kernel/scene/marks";
import type { Layer3D } from "@pe/web-kernel/scene/types";

type Edge = readonly [Vec3, Vec3];
const HALF_FT = 0.5;
const BOX_EDGES = [
  [0, 1],
  [2, 3],
  [4, 5],
  [6, 7],
  [0, 2],
  [1, 3],
  [4, 6],
  [5, 7],
  [0, 4],
  [1, 5],
  [2, 6],
  [3, 7],
] as const;

const box = (min: Vec3, max: Vec3): Edge[] => {
  const corner = (n: number): Vec3 => [
    n & 1 ? max[0] : min[0],
    n & 2 ? max[1] : min[1],
    n & 4 ? max[2] : min[2],
  ];
  return BOX_EDGES.map(([a, b]): Edge => [corner(a), corner(b)]);
};

const per = (f: (i: 0 | 1 | 2) => number): Vec3 => [f(0), f(1), f(2)];
const ink = (mark: Mark) =>
  /^#[0-9a-f]{6}$/i.test(mark.ink ?? "") ? new THREE.Color(mark.ink) : inkOf(mark.ink ?? "viz-3");

/** Build a 3D outline mark layer (used by digest-changes outlines). */
export function markLayer(mark: Mark, id = "mark"): Layer3D | null {
  const at = mark.at;
  if (typeof at === "string" || mark.kind !== "outline") return null;
  const [a, b] = "point" in at ? [at.point, at.point] : [at.from, at.to];
  const pointed = "point" in at;
  const min = per((i) => Math.min(a[i], b[i]) - (pointed ? HALF_FT : 0));
  const max = per((i) => Math.max(a[i], b[i]) + (pointed ? HALF_FT : 0));
  return {
    key: `${id}:${JSON.stringify(mark)}`,
    build: (group) => {
      group.add(markLines(box(min, max), ink(mark), { weight: 1.5 }));
    },
    frame: markFrame,
  };
}
