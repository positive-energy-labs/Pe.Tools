import { useMemo, useRef } from "react";
import { Plane, Vector3 } from "three";
import { instancePositions } from "@pe/web-kernel/scene/primitives";
import { limit, type Section } from "./geometry";
import { from, to, type Point, type Witness } from "./engine-client";
import { matches, type Geometry } from "./stage";
import type { Reading, Replay } from "./replay";

export function Draft({
  axis,
  data,
  reading,
  replay,
  pick,
  selection,
}: {
  axis: 1 | 2;
  data: Geometry;
  reading: Reading;
  replay: Replay;
  pick: (key: string | null) => void;
  selection: string | null;
}) {
  const svg = useRef<SVGSVGElement>(null);
  const plan = axis === 1,
    high = plan ? 684.1 : 16.8;
  const xy = (p: Point) => [(p[0] - 446.5) * 50, (high - p[axis]) * 50];
  const [x, y] = xy(reading.point);
  function path(line: Point[]) {
    return line.map((p) => xy(p).join(",")).join(" ");
  }
  return (
    <div className="r2-draft">
      <div className="r2-heading">
        <span className="caps">{plan ? "01   /   XY Plan" : "02   /   XZ Elevation"}</span>
        <code>
          {plan ? "Y" : "Z"} {reading.point[axis].toFixed(2)}′
        </code>
      </div>
      <svg
        ref={svg}
        aria-label={plan ? "Plan" : "Elevation"}
        viewBox={plan ? "-27 -8 306 296" : "-27 -6 306 245"}
      >
        <rect
          width="250"
          height={plan ? 275 : 225}
          fill="none"
          stroke="#a8a696"
          strokeDasharray="4 3"
        />
        {data.obstacles.map(({ instance, extent }) => {
          const [l, b] = xy(extent.min.toArray()),
            [r, t] = xy(extent.max.toArray());
          return (
            <rect
              key={instance.key}
              x={l}
              y={t}
              width={r - l}
              height={b - t}
              stroke="#87877c"
              strokeWidth=".8"
              fill={instance.key === selection ? "#d1a26d" : "#bbb9ad"}
              fillOpacity=".42"
              onClick={() => pick(instance.key)}
            />
          );
        })}
        {reading.options
          .filter((o) => o !== reading.selected)
          .map((o, i) => (
            <polyline
              key={i}
              points={path(o.polyline)}
              fill="none"
              stroke="#788680"
              strokeWidth="1.7"
              strokeDasharray="4 3"
            />
          ))}
        {reading.selected && (
          <>
            <polyline
              points={path(reading.selected.polyline)}
              fill="none"
              stroke="#007971"
              opacity=".14"
              strokeLinejoin="round"
              strokeWidth={plan ? 28 : 26}
            />
            <polyline
              points={path(reading.selected.polyline)}
              fill="none"
              stroke="#007971"
              strokeLinejoin="round"
              strokeWidth="6"
            />
          </>
        )}
        {reading.trial && (
          <polyline
            points={path(reading.trial.path)}
            fill="none"
            stroke="#bc3523"
            strokeWidth="3"
            strokeDasharray="6 3"
          />
        )}
        {[from, to].map(xy).map(([px, py], i) => (
          <g key={px}>
            <circle cx={px} cy={py} r="6" fill="#007971" stroke="white" />
            <text x={px + (i ? 10 : -17)} y={py + 4}>
              {i ? "B" : "A"}
            </text>
          </g>
        ))}
        <path
          d={"M0 " + y + "h250 M" + x + " 0v" + (plan ? 275 : 225)}
          stroke="#066a62"
          strokeDasharray="2 3"
          opacity=".65"
        />
        <circle
          aria-label={plan ? "Drag plan waypoint" : "Drag elevation waypoint"}
          data-handle=""
          cx={x}
          cy={y}
          r="9"
          stroke="#006a63"
          strokeWidth="3"
          fill="#fffdf3"
          onPointerDown={(e) => e.currentTarget.setPointerCapture(e.pointerId)}
          onPointerMove={(e) => {
            if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
            const matrix = svg.current?.getScreenCTM();
            if (!matrix) return;
            const cursor = new DOMPoint(e.clientX, e.clientY).matrixTransform(matrix.inverse());
            const next: Point = [...reading.point];
            next[0] = 446.5 + cursor.x / 50;
            next[axis] = high - cursor.y / 50;
            replay.move(limit(next), e.timeStamp);
          }}
        />
        <text x="0" y={plan ? 288 : 239}>
          446.5′
        </text>
        <text x="250" textAnchor="end" y={plan ? 288 : 239}>
          451.5′
        </text>
      </svg>
    </div>
  );
}

// Intersect the actual admitted triangles with the leg-normal plane, in local feet.
function cut(data: Geometry, section: Section) {
  const { center, normal, right, up } = section;
  const plane = new Plane().setFromNormalAndCoplanarPoint(normal, center);
  const vertices = [new Vector3(), new Vector3(), new Vector3()];
  const at = new Vector3();
  return data.obstacles.flatMap(({ instance, extent }) => {
    if (!plane.intersectsBox(extent) || extent.distanceToPoint(center) > 3) return [];
    const p = instancePositions(data.meshes, instance);
    let path = "";
    for (let i = 0; i < p.length; i += 9) {
      const distances = vertices.map((v, j) => plane.distanceToPoint(v.fromArray(p, i + 3 * j)));
      let move = true;
      for (let j = 0; j < 3; j++) {
        const k = (j + 1) % 3,
          a = distances[j],
          b = distances[k];
        if (a < 0 === b < 0) continue;
        at.lerpVectors(vertices[j], vertices[k], a / (a - b)).sub(center);
        path +=
          (move ? "M" : "L") +
          (at.dot(right) * 100).toFixed(2) +
          " " +
          (-at.dot(up) * 100).toFixed(2);
        move = false;
      }
    }
    return path ? [{ instance, path }] : [];
  });
}
export function CrossSection({
  data,
  section,
  witness,
}: {
  data: Geometry;
  section: Section;
  witness?: Witness;
}) {
  const paths = useMemo(() => cut(data, section), [data, section]);
  return (
    <div className="r2-draft">
      <div className="r2-heading">
        <span className="caps">Section · leg {section.leg + 1}</span>
        <code>{section.center.z.toFixed(2)}′ CL</code>
      </div>
      <svg viewBox="-200 -200 400 400" aria-label="Cut perpendicular to selected leg">
        <path d="M-200 0H200 M0 -200V200" stroke="#989782" strokeDasharray="6 4" />
        {paths.map(({ instance, path }) => (
          <path
            key={instance.key}
            d={path}
            fill="none"
            stroke={witness && matches(instance, witness) ? "#aa5c20" : "#8c897e"}
            strokeWidth="1.7"
          />
        ))}
        <rect
          x="-28"
          y="-26"
          width="56"
          height="52"
          stroke="#007971"
          fill="#00797115"
          strokeDasharray="5 3"
        />
        <rect x="-16" y="-14" width="32" height="28" fill="#007971" />
        <path d="M-16 -32v-8m0 4h32m0 -4v8" stroke="#3b5449" />
        <text x="0" y="-44" textAnchor="middle">
          0.32′
        </text>
        <text x="0" y="46" textAnchor="middle">
          + 0.12′
        </text>
      </svg>
    </div>
  );
}
