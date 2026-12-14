/**
 * Synchronized orthographic Plan (XY) and Elevation (XZ) interactive drafting strips.
 * Supports live pointer dragging of the 3D routing waypoint in XY or XZ, obstacle clicking,
 * clearance envelope preview, and click-to-place keep-out volumes.
 */
import { useRef, useState } from "react";
import { ROOM_BOUNDS, type SpatialObstacle, type Vec3 } from "./chadds-fixture";
import type { ComputedRouteOption, DuctProfile } from "./spatial-math";

export interface OrthoViewProps {
  axis: "plan" | "elevation";
  obstacles: readonly SpatialObstacle[];
  activeRoute: ComputedRouteOption | null;
  secondaryRoutes?: readonly ComputedRouteOption[];
  profile: DuctProfile;
  waypoint: Vec3 | null;
  onWaypointChange?: (next: Vec3) => void;
  selectedObstacleId: string | null;
  onSelectObstacle?: (id: string | null) => void;
  keepOutPlacementMode?: boolean;
  onPlaceKeepOut?: (center: Vec3) => void;
  showUnloadedVeil?: boolean;
  cutPlaneZ?: number;
}

function verdictStroke(verdict: string): string {
  switch (verdict) {
    case "HIT":
      return "var(--alarm)";
    case "NEAR":
      return "var(--caution)";
    case "CLEAR":
      return "var(--done)";
    default:
      return "var(--commit)";
  }
}

export function OrthoDraftingView(props: OrthoViewProps) {
  const svgRef = useRef<SVGSVGElement>(null);
  const [dragging, setDragging] = useState(false);

  const isPlan = props.axis === "plan";
  // ViewBox in feet with 2 ft drafting margin
  const vbX = -2;
  const vbY = -2;
  const vbW = ROOM_BOUNDS[3] + 4; // 52 ft
  const vbH = isPlan ? ROOM_BOUNDS[4] + 4 : ROOM_BOUNDS[5] + 4; // 38 ft or 18 ft

  const toSvg = (v: Vec3): [number, number] =>
    isPlan ? [v[0], ROOM_BOUNDS[4] - v[1]] : [v[0], ROOM_BOUNDS[5] - v[2]];

  const clientToWorld = (clientX: number, clientY: number): [number, number] | null => {
    const svg = svgRef.current;
    if (!svg) return null;
    const rect = svg.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) return null;
    const sx = ((clientX - rect.left) / rect.width) * vbW + vbX;
    const sy = ((clientY - rect.top) / rect.height) * vbH + vbY;
    const worldX = Math.max(4, Math.min(44, Number(sx.toFixed(2))));
    if (isPlan) {
      const worldY = Math.max(2, Math.min(32, Number((ROOM_BOUNDS[4] - sy).toFixed(2))));
      return [worldX, worldY];
    }
    const worldZ = Math.max(7.2, Math.min(12.8, Number((ROOM_BOUNDS[5] - sy).toFixed(2))));
    return [worldX, worldZ];
  };

  const updateWaypointFromEvent = (e: React.PointerEvent<SVGSVGElement>) => {
    if (!props.waypoint || !props.onWaypointChange) return;
    const pair = clientToWorld(e.clientX, e.clientY);
    if (!pair) return;
    if (isPlan) {
      props.onWaypointChange([pair[0], pair[1], props.waypoint[2]]);
    } else {
      props.onWaypointChange([pair[0], props.waypoint[1], pair[1]]);
    }
  };

  const handleSvgPointerDown = (e: React.PointerEvent<SVGSVGElement>) => {
    if (props.keepOutPlacementMode && props.onPlaceKeepOut) {
      const pair = clientToWorld(e.clientX, e.clientY);
      if (!pair) return;
      if (isPlan) {
        props.onPlaceKeepOut([pair[0], pair[1], props.waypoint?.[2] ?? 9.6]);
      } else {
        props.onPlaceKeepOut([pair[0], props.waypoint?.[1] ?? 15.0, pair[1]]);
      }
      return;
    }
  };

  const handleSvgPointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
    if (!dragging) return;
    updateWaypointFromEvent(e);
  };

  const handleSvgPointerUp = () => {
    if (dragging) setDragging(false);
  };

  const witnessIds = new Set((props.activeRoute?.witnesses ?? []).map((w) => w.obstacleId));
  const wpSvg = props.waypoint ? toSvg(props.waypoint) : null;

  return (
    <div
      className="sn-ortho-frame"
      data-keepout-mode={props.keepOutPlacementMode ? "true" : "false"}
    >
      <div className="sn-ortho-head">
        <span className="caps text-ink-2">
          {isPlan
            ? "XY PLAN · EAST GARAGE (48′ × 34′)"
            : "XZ SECTION · PLENUM ELEVATION (0′ → +14′)"}
        </span>
        <span className="font-mono text-ink-mute">
          {props.keepOutPlacementMode
            ? "Click anywhere to place keep-out box"
            : isPlan
              ? "Drag green WP to steer X/Y"
              : "Drag green WP to steer X/Z"}
        </span>
      </div>
      <svg
        ref={svgRef}
        className="sn-ortho-svg"
        viewBox={`${vbX} ${vbY} ${vbW} ${vbH}`}
        preserveAspectRatio="xMidYMid meet"
        onPointerDown={handleSvgPointerDown}
        onPointerMove={handleSvgPointerMove}
        onPointerUp={handleSvgPointerUp}
      >
        {/* Room outline */}
        <rect
          x={0}
          y={0}
          width={ROOM_BOUNDS[3]}
          height={isPlan ? ROOM_BOUNDS[4] : ROOM_BOUNDS[5]}
          fill="var(--page)"
          stroke="var(--line-2)"
          strokeWidth={0.18}
        />

        {/* Subtle 6-ft structural grid */}
        {Array.from({ length: 7 }, (_, i) => (i + 1) * 6).map((x) => (
          <line
            key={`gx-${x}`}
            x1={x}
            y1={0}
            x2={x}
            y2={isPlan ? ROOM_BOUNDS[4] : ROOM_BOUNDS[5]}
            stroke="var(--line)"
            strokeWidth={0.07}
            strokeDasharray="0.4 0.4"
          />
        ))}
        {!isPlan && (
          <>
            {/* Ceiling deck & plenum datum lines */}
            <line
              x1={0}
              y1={ROOM_BOUNDS[5] - 10.6}
              x2={ROOM_BOUNDS[3]}
              y2={ROOM_BOUNDS[5] - 10.6}
              stroke="var(--caution)"
              strokeWidth={0.09}
              strokeDasharray="0.6 0.4"
            />
            <text
              x={0.6}
              y={ROOM_BOUNDS[5] - 10.85}
              fontSize={0.95}
              fill="var(--ink-mute)"
              className="font-mono"
            >
              +10′-7″ B.O. STEEL
            </text>
            {props.cutPlaneZ !== undefined && (
              <line
                x1={0}
                y1={ROOM_BOUNDS[5] - props.cutPlaneZ}
                x2={ROOM_BOUNDS[3]}
                y2={ROOM_BOUNDS[5] - props.cutPlaneZ}
                stroke="var(--commit)"
                strokeWidth={0.14}
              />
            )}
          </>
        )}

        {/* Unloaded links coverage veil */}
        {props.showUnloadedVeil && (
          <rect
            x={15.5}
            y={isPlan ? ROOM_BOUNDS[4] - 26.5 : ROOM_BOUNDS[5] - 13.6}
            width={23}
            height={isPlan ? 19 : 4.8}
            fill="color-mix(in srgb, var(--caution) 8%, transparent)"
            stroke="var(--caution)"
            strokeWidth={0.12}
            strokeDasharray="0.7 0.5"
          />
        )}

        {/* Obstacles */}
        {props.obstacles.map((obs) => {
          const x = obs.box[0];
          const w = Math.max(0.2, obs.box[3] - obs.box[0]);
          const y = isPlan ? ROOM_BOUNDS[4] - obs.box[4] : ROOM_BOUNDS[5] - obs.box[5];
          const h = Math.max(0.2, isPlan ? obs.box[4] - obs.box[1] : obs.box[5] - obs.box[2]);
          const isSel = obs.id === props.selectedObstacleId;
          const isWit = witnessIds.has(obs.id);
          const isKeepOut = obs.category === "Keep-Out";
          return (
            <g
              key={obs.id}
              className="sn-ortho-obstacle"
              onClick={(e) => {
                e.stopPropagation();
                props.onSelectObstacle?.(obs.id);
              }}
            >
              <rect
                x={x}
                y={y}
                width={w}
                height={h}
                fill={
                  isWit
                    ? "color-mix(in srgb, var(--alarm) 24%, transparent)"
                    : isKeepOut
                      ? "color-mix(in srgb, var(--alarm) 14%, transparent)"
                      : isSel
                        ? "color-mix(in srgb, var(--commit) 28%, transparent)"
                        : "color-mix(in srgb, var(--ink) 11%, transparent)"
                }
                stroke={
                  isWit || isKeepOut ? "var(--alarm)" : isSel ? "var(--commit)" : "var(--ink-2)"
                }
                strokeWidth={isWit || isSel ? 0.24 : 0.11}
                strokeDasharray={isKeepOut ? "0.5 0.35" : undefined}
              />
              {w >= 3.2 && h >= 1.2 && (
                <text
                  x={x + 0.35}
                  y={y + Math.min(h * 0.65, 1.35)}
                  fontSize={0.95}
                  fill={isWit ? "var(--alarm)" : "var(--ink-2)"}
                  className="font-mono"
                >
                  {obs.id.toUpperCase()}
                </text>
              )}
            </g>
          );
        })}

        {/* Secondary ghost polylines */}
        {(props.secondaryRoutes ?? []).map((r) => {
          if (r.id === props.activeRoute?.id) return null;
          const pts = r.polyline.map((p) => toSvg(p).join(",")).join(" ");
          return (
            <polyline
              key={r.id}
              points={pts}
              fill="none"
              stroke="var(--ink-mute)"
              strokeOpacity={0.35}
              strokeWidth={0.22}
              strokeDasharray="0.6 0.4"
            />
          );
        })}

        {/* Active route duct envelope + centerline */}
        {props.activeRoute?.segments.map((seg) => {
          const [x1, y1] = toSvg(seg.from);
          const [x2, y2] = toSvg(seg.to);
          const ductThick = isPlan ? props.profile.widthFt : props.profile.heightFt;
          const stroke = verdictStroke(seg.verdict);
          return (
            <g key={seg.index}>
              <line
                x1={x1}
                y1={y1}
                x2={x2}
                y2={y2}
                stroke={stroke}
                strokeOpacity={0.18}
                strokeWidth={ductThick + props.profile.clearanceFt * 2}
                strokeLinecap="round"
              />
              <line
                x1={x1}
                y1={y1}
                x2={x2}
                y2={y2}
                stroke={stroke}
                strokeOpacity={0.85}
                strokeWidth={ductThick * 0.55}
                strokeLinecap="round"
              />
            </g>
          );
        })}

        {/* Witness closest-point markers */}
        {props.activeRoute?.witnesses.map((w) => {
          const [wx, wy] = toSvg(w.closestPoint);
          return (
            <circle
              key={`w-${w.obstacleId}`}
              cx={wx}
              cy={wy}
              r={0.55}
              fill={w.relation === "HIT" ? "var(--alarm)" : "var(--caution)"}
              stroke="var(--page)"
              strokeWidth={0.16}
            />
          );
        })}

        {/* Draggable Waypoint Handle */}
        {wpSvg && props.onWaypointChange && (
          <g
            data-ortho-waypoint={props.axis}
            style={{ cursor: "grab" }}
            onPointerDown={(e) => {
              e.stopPropagation();
              (e.currentTarget as unknown as Element).setPointerCapture?.(e.pointerId);
              setDragging(true);
            }}
          >
            <circle
              cx={wpSvg[0]}
              cy={wpSvg[1]}
              r={1.15}
              fill="color-mix(in srgb, var(--pea) 22%, transparent)"
              stroke="var(--pea)"
              strokeWidth={0.22}
            />
            <circle cx={wpSvg[0]} cy={wpSvg[1]} r={0.48} fill="var(--pea)" />
          </g>
        )}
      </svg>
    </div>
  );
}
