import { BoxGeometry, CylinderGeometry, Vector3 } from "three";
import { SceneMeshes, type SceneInstance } from "@pe/web-kernel/scene/types";
import { box, lengthOf, room, vec } from "./geometry";
import {
  from,
  to,
  profile,
  Stale,
  type Point,
  type World,
  type Witness,
  type Segments,
  type Option,
} from "./engine-client";

// Simplified Chadds masses. Browser inspection uses sampled box distances, never triangle certification.
// Keep box faces inside the section limits so they never coincide with generated cut caps.
const equipment = [
  [6953852, "Mechanical Equipment", [448.185, 680.754, 13, 450.612, 682.504, 14.792]],
  [7116019, "Electrical Fixtures", [449.351, 681.443, 13.812, 449.547, 681.673, 14.188]],
  [6953999, "Ducts", [448.985, 681.124, 14.792, 449.402, 681.541, 16.65]],
  [6954084, "Ducts", [448.985, 681.905, 14.792, 449.402, 682.322, 16.79]],
  [6956138, "Ducts", [448.313, 681.124, 14.792, 448.73, 681.541, 16.119]],
  [6956167, "Ducts", [448.313, 681.905, 14.792, 448.73, 682.322, 15.256]],
  [8763396, "Ducts", [446.51, 682.19, 13.01, 448.071, 683.916, 14.656]],
  [8763461, "Ducts", [446.51, 682.372, 14.656, 447.7, 683.705, 16.261]],
  [12888005, "Pipes", [449.15, 678.993, 12.573, 449.41, 684.09, 12.833]],
  [12888020, "Pipes", [448.831, 678.671, 12.573, 449.091, 684.09, 12.833]],
  [1376449, "Structural Framing", [450.553, 679.409, 12.437, 450.99, 679.846, 16.79]],
  [12719219, "Ducts", [447.4, 681.526, 15.36, 448.448, 682.04, 15.777]],
  [12719783, "Ducts", [448.153, 681.745, 15.256, 448.73, 682.322, 15.777]],
  [9475509, "Ducts", [449.587, 682.541, 16.313, 451.49, 684.09, 16.79]],
  [9475637, "Ducts", [447.837, 682.541, 16.313, 449.587, 684.09, 16.79]],
  [6513916, "Mechanical Equipment", [446.51, 683.916, 12.915, 451.061, 684.09, 14.752]],
] satisfies [number, string, number[]][];
export function fixtureMeshes() {
  const vertices: number[] = [],
    instances: SceneInstance[] = [];
  for (const [id, category, values] of equipment) {
    const bounds = box(values),
      size = bounds.getSize(new Vector3()),
      center = bounds.getCenter(new Vector3());
    const solid =
      category === "Pipes"
        ? new CylinderGeometry(size.x / 2, size.x / 2, size.y, 20)
        : new BoxGeometry(...size.toArray());
    const positions = solid
      .translate(...center.toArray())
      .toNonIndexed()
      .getAttribute("position");
    instances.push({
      key: "fixture:" + id,
      revitId: id,
      sourceElementId: id,
      uniqueId: "fixture:" + id,
      category,
      categoryId: null,
      documentKey: "fixture",
      linkInstanceId: null,
      focus: true,
      firstVertex: vertices.length / 3,
      vertexCount: positions.count,
    });
    vertices.push(...positions.array);
    solid.dispose();
  }
  return new SceneMeshes(new Float32Array(vertices), room, instances);
}
const paths: Point[][] = [
  [
    from,
    [447.82, 680.43, 13.8],
    [448.75, 680.35, 13.8],
    [450.95, 680.35, 13.8],
    [451, 680.85, 13.8],
    to,
  ],
  [from, [448.62, 679.51, 13.8], [450.4, 680.35, 13.8], [451, 680.44, 13.8], to],
  [from, [447.7, 680.3, 14.4], [450.95, 680.3, 14.4], [451, 680.85, 13.8], to],
];
function inspect(line: Point[], removed: boolean, wide = false): Segments {
  return line.slice(1).map((p, i) => {
    const start = vec(line[i]),
      end = vec(p),
      n = Math.ceil(start.distanceTo(end) * 40) || 1;
    const hits: Witness[] = [];
    for (const [elementId, category, values] of equipment) {
      if (removed && elementId === 6953852) continue;
      const obstacle = box(values);
      const envelope = obstacle
        .clone()
        .expandByVector(
          new Vector3(profile.widthFt / 2, profile.widthFt / 2, profile.heightFt / 2),
        );
      let gap = Infinity;
      const closest = new Vector3(),
        sample = new Vector3();
      for (let j = 0; j <= n; j++) {
        sample.lerpVectors(start, end, j / n);
        const d = envelope.distanceToPoint(sample);
        if (d < gap) {
          gap = d;
          obstacle.clampPoint(sample, closest);
        }
      }
      if (gap < (wide ? 0.5 : profile.clearanceFt))
        hits.push({
          elementId,
          category,
          uniqueId: "fixture:" + elementId,
          linkInstanceUniqueId: null,
          relation: gap === 0 ? "HIT" : "NEAR",
          distanceFt: gap,
          closestPoint: closest.toArray(),
        });
    }
    hits.sort((a, b) => a.distanceFt - b.distanceFt);
    return {
      status: hits[0]?.relation ?? "UNKNOWN",
      witnesses: wide ? hits.slice(0, 1) : hits,
      totalWitnesses: hits.length,
      exactVerified: false,
      coverageComplete: false,
      reason: "Sampled fixture boxes",
    };
  });
}
export function fixtureWorld(): World {
  const candidate = (polyline: Point[]): Option => ({
    polyline,
    lengthFt: lengthOf(polyline),
    segments: inspect(polyline, world.revision > 1),
    exactVerified: false,
    certified: false,
  });
  const free = (o: Option) => o.segments.every((s) => !s.totalWitnesses);
  const world: World = {
    load: null,
    revision: 1,
    close() {},
    async solve() {
      const start = performance.now();
      const options = paths
        .map(candidate)
        .filter(free)
        .sort((a, b) => a.lengthFt - b.lengthFt);
      return { options, steerToken: String(world.revision), elapsedMs: performance.now() - start };
    },
    async steer(token, via) {
      if (token !== String(world.revision)) throw new Stale(world.revision);
      const start = performance.now();
      const options = paths.map((path) => {
        const index = path.findIndex((p) => p[0] >= via[0]);
        return candidate([
          ...path.slice(0, Math.max(index, 1)),
          via,
          ...path.slice(index < 1 ? 1 : index),
        ]);
      });
      const option =
        [candidate([from, via, to]), ...options]
          .filter(free)
          .sort((a, b) => a.lengthFt - b.lengthFt)[0] ?? null;
      return { option, elapsedMs: performance.now() - start };
    },
    async sweep(line, wide) {
      const start = performance.now(),
        segments = inspect(line, world.revision > 1, wide);
      return {
        status: segments.some((s) => s.status === "HIT")
          ? "HIT"
          : segments.some((s) => s.status === "NEAR")
            ? "NEAR"
            : "UNKNOWN",
        segments,
        elapsedMs: performance.now() - start,
      };
    },
    async remove() {
      world.revision++;
      return 1;
    },
  };
  return world;
}
