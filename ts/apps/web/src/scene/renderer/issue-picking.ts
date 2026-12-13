import type { Size } from "@pe/web-kernel/scene/projection";
import type { IssueTarget, Layer3D } from "@pe/web-kernel/scene/types";
import * as THREE from "three";
import { LineSegments2 } from "three/addons/lines/LineSegments2.js";

/** The pointer within this many px of an issue mark is reaching for it (a pre-hover cue). */
const REACH_PX = 24;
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

const segPoint = new THREE.Vector3();
const segBox = new THREE.Box3();
const projA = new THREE.Vector3();
const projB = new THREE.Vector3();

/** World segments of a layer's marks: its pixel lines exactly, anything else by its box edges. */
export function segmentsOf(group: THREE.Group): Float32Array {
  group.updateMatrixWorld(true);
  const out: number[] = [];
  group.traverse((object) => {
    if (object instanceof LineSegments2) {
      if (object.userData.casing || object.userData.behind) return;
      const start = object.geometry.getAttribute("instanceStart");
      const end = object.geometry.getAttribute("instanceEnd");
      for (let i = 0; i < start.count; i++)
        for (const a of [start, end]) {
          segPoint.fromBufferAttribute(a, i).applyMatrix4(object.matrixWorld);
          out.push(segPoint.x, segPoint.y, segPoint.z);
        }
    } else if (object instanceof THREE.Mesh && object.layers.isEnabled(0)) {
      segBox.setFromObject(object);
      const { min, max } = segBox;
      const corner = (i: number) => [
        i & 1 ? max.x : min.x,
        i & 2 ? max.y : min.y,
        i & 4 ? max.z : min.z,
      ];
      for (const [i, j] of BOX_EDGES) out.push(...corner(i), ...corner(j));
    }
  });
  return new Float32Array(out);
}

/** Screen distance (CSS px) from a point to the nearest projected segment; Infinity off-screen. */
function distanceTo(
  segments: Float32Array,
  x: number,
  y: number,
  camera: THREE.Camera,
  size: Size,
): number {
  let best = Infinity;
  for (let i = 0; i < segments.length; i += 6) {
    projA.set(segments[i]!, segments[i + 1]!, segments[i + 2]!).project(camera);
    projB.set(segments[i + 3]!, segments[i + 4]!, segments[i + 5]!).project(camera);
    if (projA.z > 1 || projB.z > 1) continue;
    const ax = ((projA.x + 1) / 2) * size.width;
    const ay = ((1 - projA.y) / 2) * size.height;
    const dx = ((projB.x + 1) / 2) * size.width - ax;
    const dy = ((1 - projB.y) / 2) * size.height - ay;
    const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy || 1)));
    best = Math.min(best, Math.hypot(x - ax - t * dx, y - ay - t * dy));
  }
  return best;
}

export function createIssuePicker(opts: {
  canvas: HTMLCanvasElement;
  getCamera: () => THREE.Camera;
  getPlaneHeight: () => number | null;
  getOrbitViewHeight: () => number;
  getSize: () => Size;
  clipContains: (point: readonly number[]) => boolean;
  getLayers: () => Iterable<{ layer: Layer3D; group: THREE.Group }>;
  getReachSegments: (key: string) => Float32Array | undefined;
  getLitIssue: () => string | null;
  getFocusedIssue: () => string | null;
  setReachedIssue: (next: string | null) => void;
}) {
  const {
    canvas,
    getCamera,
    getPlaneHeight,
    getOrbitViewHeight,
    getSize,
    clipContains,
    getLayers,
    getReachSegments,
    getLitIssue,
    getFocusedIssue,
    setReachedIssue,
  } = opts;
  const issueRay = new THREE.Raycaster();
  const pointer = new THREE.Vector2();

  return {
    pickIssue: (at: { clientX: number; clientY: number }): IssueTarget | null => {
      const rect = canvas.getBoundingClientRect();
      if (!rect.width || !rect.height) return null;
      pointer.set(
        ((at.clientX - rect.left) / rect.width) * 2 - 1,
        1 - ((at.clientY - rect.top) / rect.height) * 2,
      );
      issueRay.setFromCamera(pointer, getCamera());
      const planeHeight = getPlaneHeight();
      // A seven-pixel hit allowance keeps short join bars usable at a system-wide fit.
      issueRay.params.Line!.threshold = ((planeHeight ?? getOrbitViewHeight()) / rect.height) * 7;
      // Pixel lines: their own width plus this many px across.
      issueRay.params.Line2 = { threshold: 12 };
      const litIssue = getLitIssue();
      const focusedIssue = getFocusedIssue();
      let nearest = Infinity;
      let picked: IssueTarget | null = null;
      for (const { layer, group } of getLayers()) {
        if (!layer.targets?.length) continue;
        group.updateMatrixWorld(true);
        const hit = issueRay
          .intersectObject(group, true)
          .find((item) => clipContains(item.point.toArray()));
        if (!hit || hit.distance >= nearest) continue;
        nearest = hit.distance;
        picked =
          layer.targets.find((t) => t.key === litIssue || t.key === focusedIssue) ??
          layer.targets[0]!;
      }
      return picked;
    },
    /** The pointer approaching marks: the nearest issue within `REACH_PX` takes the reach rung. */
    reach: (at: { clientX: number; clientY: number } | null) => {
      let next: string | null = null;
      if (at) {
        const rect = canvas.getBoundingClientRect();
        const x = at.clientX - rect.left;
        const y = at.clientY - rect.top;
        const camera = getCamera();
        const size = getSize();
        let nearest = REACH_PX;
        for (const { layer } of getLayers()) {
          const segments = getReachSegments(layer.key);
          if (!segments || !layer.targets?.length) continue;
          const d = distanceTo(segments, x, y, camera, size);
          if (d > nearest) continue;
          nearest = d;
          next = layer.targets[0]!.key;
        }
      }
      setReachedIssue(next);
    },
  };
}
