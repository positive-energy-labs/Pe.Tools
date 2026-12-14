import { useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@pe/ui/write";
import { instanceBounds } from "@pe/web-kernel/scene/geometry";
import { sectionVolume } from "@pe/web-kernel/scene/section";
import { SceneMeshes, type Layer3D, type SceneInstance } from "@pe/web-kernel/scene/types";
import { sectionProject, type Project } from "@pe/web-kernel/scene/projection";
import * as T from "three";
import { Scene3D } from "#/scene/scene3d";
import { useSceneArtifact } from "#/scene/use-scene";
import { useLiveOrbit } from "#/scene/live-orbit";
import { artifactId, corridor, from, to, type Point, type Witness } from "./engine-client";
import { fixtureMeshes } from "./fixture";
import { bounds, box, limit, room, vec, type Section } from "./geometry";
import { home, type Recipe } from "./recipe";
import type { Reading, Replay } from "./replay";

const range = box(corridor);
export function useGeometry(live: boolean, removed: boolean) {
  const source = useSceneArtifact(live ? artifactId : null);
  const geometry = useMemo(() => {
    const all = live ? source.meshes : fixtureMeshes();
    if (!all) return null;
    const obstacles = Array.from(instanceBounds(all)).flatMap(([instance, b]) => {
      if (removed && instance.revitId === 6953852) return [];
      const extent = box([b.minX, b.minY, b.minZ, b.maxX, b.maxY, b.maxZ]);
      return extent.intersectsBox(range) ? [{ instance, extent: extent.intersect(range) }] : [];
    });
    // Keep the original triangle ranges. Frame the corridor independently of the rest of the capture.
    const meshes = new SceneMeshes(
      all.positions,
      room,
      obstacles.map((o) => o.instance),
    );
    return {
      meshes,
      obstacles,
      categories: Array.from(new Set(obstacles.map((o) => o.instance.category))).sort(),
    };
  }, [live, source.meshes, removed]);
  return { geometry, error: source.error };
}
export type Geometry = NonNullable<ReturnType<typeof useGeometry>["geometry"]>;
export const matches = (instance: SceneInstance, w: Witness) =>
  instance.uniqueId === w.uniqueId &&
  (w.linkInstanceUniqueId
    ? instance.key.includes(w.linkInstanceUniqueId)
    : instance.linkInstanceId === null);
function paint(instance: SceneInstance) {
  return instance.revitId === 6953852 ||
    instance.revitId === 7116019 ||
    instance.category === "Ducts" ||
    instance.category === "Duct Fittings"
    ? { tier: "subject" as const, kind: instance.category }
    : { tier: "context" as const, kind: instance.category };
}
const kinds: Record<string, string> = {
  "Mechanical Equipment": "#dbceae",
  "Electrical Fixtures": "#996a45",
  Ducts: "#c9d4d7",
  "Duct Fittings": "#c4ced0",
  "Structural Framing": "#756c62",
  Pipes: "#a17355",
};
function overlay(
  line: Point[],
  rejected: boolean,
  section: Section | null,
  hits: T.Box3[],
  near: boolean,
): Layer3D {
  return {
    key: "corridor",
    build(group) {
      function stroke(p: T.Vector3[], color: string) {
        const material = new T.LineBasicMaterial({ color });
        const line = new T.Line(new T.BufferGeometry().setFromPoints(p), material);
        line.computeLineDistances();
        group.add(line);
      }
      function outline(b: T.Box3, color: string) {
        const g = new T.BoxGeometry(...b.getSize(new T.Vector3()).toArray());
        const edges = new T.LineSegments(
          new T.EdgesGeometry(g),
          new T.LineBasicMaterial({ color, transparent: true, depthTest: false, opacity: 0.88 }),
        );
        edges.position.copy(b.getCenter(new T.Vector3()));
        group.add(edges);
        g.dispose();
      }
      for (let i = 0; i <= 11; i++) {
        const y = 678.6 + i * 0.5;
        stroke([new T.Vector3(446.5, y, 12.31), new T.Vector3(451.5, y, 12.31)], "#cbc6b9");
        if (i < 11)
          stroke(
            [
              new T.Vector3(446.5 + i * 0.5, 678.6, 12.31),
              new T.Vector3(446.5 + i * 0.5, 684.1, 12.31),
            ],
            "#cbc6b9",
          );
      }
      const color = rejected ? "#799798" : "#00a591";
      const material = new T.MeshLambertMaterial({ color });
      for (const [i, p] of line.entries()) {
        const at = vec(p);
        const joint = new T.Mesh(
          new T.SphereGeometry(i === 0 || i === line.length - 1 ? 0.184 : 0.14, 18, 14),
          material,
        );
        joint.position.copy(at);
        group.add(joint);
        if (i === 0) continue;
        const last = vec(line[i - 1]),
          axis = at.clone().sub(last);
        if (axis.length() < 0.0001) continue;
        const tube = new T.Mesh(new T.CylinderGeometry(0.14, 0.14, axis.length(), 18), material);
        tube.position.lerpVectors(last, at, 0.5);
        tube.quaternion.setFromUnitVectors(new T.Vector3(0, 1, 0), axis.normalize());
        group.add(tube);
      }
      for (const extent of hits) outline(extent, near ? "#a9661b" : "#bf3623");
      if (section) {
        const { right, up, normal, center } = section;
        const plane = new T.Mesh(
          new T.PlaneGeometry(4, 4),
          new T.MeshBasicMaterial({
            color: "#00a68b",
            side: T.DoubleSide,
            transparent: true,
            opacity: 0.23,
            depthWrite: false,
          }),
        );
        plane.setRotationFromMatrix(new T.Matrix4().makeBasis(right, up, normal.clone().negate()));
        plane.position.copy(center);
        group.add(plane);
        stroke(
          [
            [-2, -2],
            [2, -2],
            [2, 2],
            [-2, 2],
            [-2, -2],
          ].map(([x, y]) => center.clone().addScaledVector(right, x).addScaledVector(up, y)),
          "#00796c",
        );
      }
    },
  };
}
type Camera = Recipe["camera"];
type Props = {
  data: Geometry;
  replay: Replay;
  reading: Reading;
  camera: Camera;
  setCamera: (v: Camera) => void;
  section: Section | null;
  drag: boolean;
  hits: Witness[];
  selection: string | null;
  pick: (key: string | null) => void;
  onPickTime: (elapsed: number) => void;
  cuts: number[];
  hidden: string[];
  ghost: boolean;
  title: string;
};
export function Stage({
  data,
  replay,
  reading,
  camera,
  setCamera,
  section,
  drag,
  hits,
  selection,
  pick,
  onPickTime,
  cuts,
  hidden,
  ghost,
  title,
}: Props) {
  const orbit = useLiveOrbit(camera, setCamera, replay);
  const clip = useMemo(() => sectionVolume({ kind: "box", bounds: bounds(cuts) }), [cuts]);
  const [project, setProject] = useState<Project>();
  const grab = useRef<{ point: Point; x: number; y: number } | null>(null);
  const [vertical, setVertical] = useState(false);
  const { selected, point, decoded } = reading;
  const trial = drag ? reading.trial : null;
  const trace = trial?.path ?? (ghost ? [from, to] : null);
  const projection = project && sectionProject(project, { kind: "box", bounds: bounds(cuts) });
  const dashes =
    trace &&
    projection?.lines?.(trace).map((leg) => leg.map((p) => project?.(p)?.join(",")).join(" "));
  const visible = useMemo(
    () =>
      new Set(data.meshes.instances.filter((i) => !hidden.includes(i.category)).map((i) => i.key)),
    [data, hidden],
  );
  const layers = useMemo(
    () => [
      overlay(
        selected?.polyline ?? [],
        !!trial,
        section,
        data.obstacles
          .filter((o) => visible.has(o.instance.key) && hits.some((w) => matches(o.instance, w)))
          .map((o) => o.extent),
        hits.some((w) => w.relation === "NEAR"),
      ),
    ],
    [selected, trial, section, hits, data, visible],
  );
  useEffect(() => {
    if (decoded === undefined) return;
    // The scene submits in rAF. Sample after the intervening paint opportunity.
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => replay.painted(decoded));
    });
    return () => cancelAnimationFrame(frame);
  }, [decoded, replay]);
  const pos = project?.(point);
  const anchor = data.obstacles.find((o) => o.instance.key === selection);
  const label = anchor && project?.(anchor.extent.getCenter(new T.Vector3()).toArray());
  return (
    <div className="r2-stage">
      <Scene3D
        className="r2-canvas"
        meshes={data.meshes}
        orbit={orbit}
        paintOf={paint}
        kinds={kinds}
        readout={null}
        onProject={(fn) => setProject(() => fn)}
        layers={layers}
        clipVolume={clip}
        isolated={visible}
        selected={selection ? new Set([selection]) : undefined}
        onPick={(instance, event) => {
          onPickTime(performance.now() - event.timeStamp);
          pick(instance?.key ?? null);
        }}
      />
      {dashes && (
        <svg className="r2-trace" aria-hidden="true">
          {dashes.map((points, i) => (
            <polyline
              key={i}
              points={points}
              fill="none"
              stroke={trial || hits.some((w) => w.relation === "HIT") ? "#c43122" : "#925e3f"}
              strokeWidth={3}
              strokeDasharray="7 5"
            />
          ))}
        </svg>
      )}
      <div className="r2-corner caps">{title}</div>
      <div className="r2-tools">
        {drag && (
          <Button
            kind="quiet"
            label={vertical ? "Drag Z" : "Drag XY"}
            onPress={() => setVertical(!vertical)}
          />
        )}
        <Button kind="quiet" label="Axon" onPress={() => setCamera({ ...home })} />
        <Button
          kind="quiet"
          label="Top"
          onPress={() => setCamera({ ...home, yaw: -90, elev: 89.9 })}
        />
      </div>
      {label && anchor && visible.has(anchor.instance.key) && (
        <span className="r2-tag" style={{ left: label[0], top: label[1] }}>
          {anchor.instance.revitId === 6953852 ? "RV-7" : anchor.instance.category} ·{" "}
          {anchor.instance.sourceElementId}
        </span>
      )}
      {drag && pos && project && (
        <button
          type="button"
          className="r2-grip"
          aria-label="Drag 3D waypoint"
          disabled={!!reading.frozen || reading.busy}
          style={{ left: pos[0], top: pos[1] }}
          onPointerDown={(e) => {
            e.currentTarget.setPointerCapture(e.pointerId);
            grab.current = { point, x: e.clientX, y: e.clientY };
          }}
          onLostPointerCapture={() => {
            grab.current = null;
          }}
          onPointerMove={(e) => {
            const g = grab.current;
            if (!g) return;
            const [x, y, z] = g.point,
              a = project(g.point),
              b = project([x + 1, y, z]),
              c = project([x, y + 1, z]),
              d = project([x, y, z + 1]);
            if (!a || !b || !c || !d) return;
            const dx = e.clientX - g.x,
              dy = e.clientY - g.y;
            const u = b[0] - a[0],
              v = b[1] - a[1],
              s = c[0] - a[0],
              t = c[1] - a[1],
              det = u * t - v * s;
            if (vertical || e.shiftKey) {
              if (Math.abs(d[1] - a[1]) > 1)
                replay.move(limit([x, y, z + dy / (d[1] - a[1])]), e.timeStamp);
            } else if (Math.abs(det) > 1)
              replay.move(
                limit([x + (dx * t - dy * s) / det, y + (dy * u - dx * v) / det, z]),
                e.timeStamp,
              );
          }}
        />
      )}
      <div className="r2-caption">
        {drag ? "Drag ring · Shift for Z" : "Orbit · scroll to zoom"}
      </div>
      <div className="r2-caption end font-mono">{data.obstacles.length} local solids · ft</div>
    </div>
  );
}
