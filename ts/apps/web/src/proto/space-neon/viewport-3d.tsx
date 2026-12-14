/**
 * Genuine interactive Three.js 3D viewport with automatic Canvas 2D perspective fallback.
 * Renders East Garage Mechanical Room geometry, duct corridor prisms, ghost diffs,
 * BVH octrees, voxel grids, witness boxes, section clip planes, and a live draggable
 * 3D waypoint handle — guaranteed visible geometry in both hardware WebGL and SwiftShader.
 */
import { useEffect, useImperativeHandle, useRef, useState, type Ref } from "react";
import * as THREE from "three";
import {
  ROOM_BOUNDS,
  type Aabb6,
  type ObstacleCategory,
  type SpatialObstacle,
  type Vec3,
} from "./chadds-fixture";
import type { BvhBoxNode, ComputedRouteOption, DuctProfile, SweptWitness } from "./spatial-math";

export interface CameraPose {
  azimuth: number;
  elevation: number;
  distance: number;
  target: Vec3;
}

export interface ViewportPin {
  readonly id: string;
  readonly index: number;
  readonly position: Vec3;
  readonly label: string;
  readonly tone: "neutral" | "caution" | "alarm" | "pea";
}

export interface Viewport3DHandle {
  exportPng: () => string | null;
  resetCamera: () => void;
}

export interface Viewport3DProps {
  ref?: Ref<Viewport3DHandle>;
  obstacles: readonly SpatialObstacle[];
  visibleCategories?: ReadonlySet<ObstacleCategory>;
  activeRoute?: ComputedRouteOption | null;
  secondaryRoutes?: readonly ComputedRouteOption[];
  ghostPolyline?: readonly Vec3[] | null;
  profile?: DuctProfile;
  waypoint?: Vec3 | null;
  waypointDragAxis?: "xy" | "z";
  onWaypointChange?: (next: Vec3) => void;
  selectedObstacleId?: string | null;
  onSelectObstacle?: (id: string | null) => void;
  witnesses?: readonly SweptWitness[];
  highlightWitnessBox?: Aabb6 | null;
  clipBox?: Aabb6 | null;
  bvhNodes?: readonly BvhBoxNode[];
  showVoxelGrid?: boolean;
  showUnloadedVeil?: boolean;
  showClearanceEnvelope?: boolean;
  contextOpacity?: number;
  darkStage?: boolean;
  pins?: readonly ViewportPin[];
  pinMode?: boolean;
  onAddPin?: (worldPos: Vec3) => void;
  initialPose?: Partial<CameraPose>;
  cameraPose?: CameraPose;
  onCameraPoseChange?: (pose: CameraPose) => void;
  caption?: string;
}

const ROOM_CENTER: Vec3 = [
  (ROOM_BOUNDS[0] + ROOM_BOUNDS[3]) * 0.5,
  (ROOM_BOUNDS[1] + ROOM_BOUNDS[4]) * 0.5,
  (ROOM_BOUNDS[2] + ROOM_BOUNDS[5]) * 0.5,
];

const DEFAULT_POSE: CameraPose = {
  azimuth: 0.74,
  elevation: 0.44,
  distance: 52,
  target: [24, 17, 9.5],
};

function toThree(v: Vec3): THREE.Vector3 {
  return new THREE.Vector3(v[0] - ROOM_CENTER[0], v[2], -(v[1] - ROOM_CENTER[1]));
}

function fromThree(v: THREE.Vector3): Vec3 {
  return [
    Number((v.x + ROOM_CENTER[0]).toFixed(2)),
    Number((-v.z + ROOM_CENTER[1]).toFixed(2)),
    Number(v.y.toFixed(2)),
  ];
}

function categoryColor(category: ObstacleCategory, darkStage: boolean): number {
  switch (category) {
    case "Structural Framing":
      return darkStage ? 0x6b7785 : 0x7a7368;
    case "Structural Columns":
      return darkStage ? 0x5c646d : 0x999082;
    case "Cable Trays":
      return darkStage ? 0xc79246 : 0x9e712c;
    case "Pipes":
      return darkStage ? 0x4f839c : 0x3f6485;
    case "Sprinklers":
      return darkStage ? 0xb5534c : 0x8f3a32;
    case "Ducts":
      return darkStage ? 0x6f9475 : 0x58765c;
    case "Mechanical Equipment":
      return darkStage ? 0x78746c : 0x8a8275;
    case "Keep-Out":
      return 0xb3140a;
  }
}

function verdictColor(verdict: string): number {
  switch (verdict) {
    case "HIT":
      return 0xb3140a;
    case "NEAR":
      return 0xb87b1e;
    case "CLEAR":
      return 0x486531;
    default:
      return 0x3f6485;
  }
}

function buildDuctSegmentMesh(
  from: Vec3,
  to: Vec3,
  widthFt: number,
  heightFt: number,
  color: number,
  opacity: number,
  wireframeOnly = false,
): THREE.Object3D {
  const a = toThree(from);
  const b = toThree(to);
  const dir = new THREE.Vector3().subVectors(b, a);
  const len = Math.max(dir.length(), 0.05);
  const mid = new THREE.Vector3().addVectors(a, b).multiplyScalar(0.5);

  const geo = new THREE.BoxGeometry(widthFt, heightFt, len);
  const group = new THREE.Group();
  group.position.copy(mid);
  group.lookAt(b);

  if (!wireframeOnly) {
    const mat = new THREE.MeshStandardMaterial({
      color,
      roughness: 0.52,
      metalness: 0.14,
      transparent: opacity < 1,
      opacity,
    });
    group.add(new THREE.Mesh(geo, mat));
  }
  const edges = new THREE.LineSegments(
    new THREE.EdgesGeometry(geo),
    new THREE.LineBasicMaterial({
      color: wireframeOnly ? color : 0x211d18,
      transparent: true,
      opacity: wireframeOnly ? 0.85 : 0.45,
    }),
  );
  group.add(edges);
  return group;
}

function makeWireBox(box: Aabb6, color: number, opacity = 0.85): THREE.LineSegments {
  const sx = Math.max(0.05, box[3] - box[0]);
  const sy = Math.max(0.05, box[4] - box[1]);
  const sz = Math.max(0.05, box[5] - box[2]);
  const geo = new THREE.BoxGeometry(sx, sz, sy);
  const edges = new THREE.LineSegments(
    new THREE.EdgesGeometry(geo),
    new THREE.LineBasicMaterial({ color, transparent: true, opacity }),
  );
  const center = toThree([
    (box[0] + box[3]) * 0.5,
    (box[1] + box[4]) * 0.5,
    (box[2] + box[5]) * 0.5,
  ]);
  edges.position.copy(center);
  return edges;
}

function positionCamera(camera: THREE.PerspectiveCamera, pose: CameraPose) {
  const tgt = toThree(pose.target);
  const cosEl = Math.cos(pose.elevation);
  const x = tgt.x + pose.distance * cosEl * Math.sin(pose.azimuth);
  const y = tgt.y + pose.distance * Math.sin(pose.elevation);
  const z = tgt.z + pose.distance * cosEl * Math.cos(pose.azimuth);
  camera.position.set(x, y, z);
  camera.lookAt(tgt);
  camera.updateMatrixWorld();
}

function projectToScreen(
  worldPos: Vec3,
  camera: THREE.PerspectiveCamera,
  width: number,
  height: number,
): { x: number; y: number; visible: boolean } {
  const v = toThree(worldPos).project(camera);
  return {
    x: (v.x * 0.5 + 0.5) * width,
    y: (-v.y * 0.5 + 0.5) * height,
    visible: v.z >= -1 && v.z <= 1,
  };
}

/**
 * Software Canvas 2D fallback renderer using the exact same Three.js PerspectiveCamera matrix,
 * ensuring visible shaded 3D drafting geometry even if WebGL is disabled in headless environments.
 */
function renderSoftwareFallback(
  canvas: HTMLCanvasElement,
  camera: THREE.PerspectiveCamera,
  props: Viewport3DProps,
) {
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const w = canvas.width;
  const h = canvas.height;
  const dark = !!props.darkStage;

  ctx.fillStyle = dark ? "#181612" : "#fbf8f1";
  ctx.fillRect(0, 0, w, h);

  const proj = (v: Vec3) => projectToScreen(v, camera, w, h);

  // Subtle floor grid
  ctx.strokeStyle = dark ? "rgba(237,230,217,0.08)" : "rgba(33,29,24,0.09)";
  ctx.lineWidth = 1;
  for (let x = 0; x <= 48; x += 6) {
    const a = proj([x, 0, 0]);
    const b = proj([x, 34, 0]);
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    ctx.stroke();
  }
  for (let y = 0; y <= 34; y += 6) {
    const a = proj([0, y, 0]);
    const b = proj([48, y, 0]);
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    ctx.stroke();
  }

  const drawBox = (box: Aabb6, fill: string, stroke: string, lineWidth = 1) => {
    const corners: Vec3[] = [
      [box[0], box[1], box[2]],
      [box[3], box[1], box[2]],
      [box[3], box[4], box[2]],
      [box[0], box[4], box[2]],
      [box[0], box[1], box[5]],
      [box[3], box[1], box[5]],
      [box[3], box[4], box[5]],
      [box[0], box[4], box[5]],
    ];
    const pts = corners.map(proj);
    const faces = [
      [4, 5, 6, 7],
      [0, 1, 5, 4],
      [1, 2, 6, 5],
      [2, 3, 7, 6],
      [3, 0, 4, 7],
    ];
    ctx.fillStyle = fill;
    ctx.strokeStyle = stroke;
    ctx.lineWidth = lineWidth;
    for (const f of faces) {
      ctx.beginPath();
      f.forEach((idx, i) => {
        const p = pts[idx]!;
        if (i === 0) ctx.moveTo(p.x, p.y);
        else ctx.lineTo(p.x, p.y);
      });
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
    }
  };

  // Sort obstacles back-to-front by camera distance
  const visible = props.obstacles.filter(
    (o) => !props.visibleCategories || props.visibleCategories.has(o.category),
  );
  const sorted = [...visible].sort((a, b) => {
    const ca = toThree([
      (a.box[0] + a.box[3]) * 0.5,
      (a.box[1] + a.box[4]) * 0.5,
      (a.box[2] + a.box[5]) * 0.5,
    ]);
    const cb = toThree([
      (b.box[0] + b.box[3]) * 0.5,
      (b.box[1] + b.box[4]) * 0.5,
      (b.box[2] + b.box[5]) * 0.5,
    ]);
    return cb.distanceTo(camera.position) - ca.distanceTo(camera.position);
  });

  for (const obs of sorted) {
    const hex = `#${categoryColor(obs.category, dark).toString(16).padStart(6, "0")}`;
    const isSel = obs.id === props.selectedObstacleId;
    drawBox(
      obs.box,
      isSel ? "rgba(63,100,133,0.45)" : `${hex}55`,
      isSel ? "#211d18" : hex,
      isSel ? 2 : 1,
    );
  }

  // Secondary routes
  for (const r of props.secondaryRoutes ?? []) {
    if (r.id === props.activeRoute?.id) continue;
    ctx.strokeStyle = dark ? "rgba(237,230,217,0.28)" : "rgba(86,78,66,0.3)";
    ctx.lineWidth = 1.5;
    ctx.setLineDash([4, 3]);
    ctx.beginPath();
    r.polyline.forEach((pt, i) => {
      const p = proj(pt);
      if (i === 0) ctx.moveTo(p.x, p.y);
      else ctx.lineTo(p.x, p.y);
    });
    ctx.stroke();
    ctx.setLineDash([]);
  }

  // Active route segments
  if (props.activeRoute) {
    for (const seg of props.activeRoute.segments) {
      const a = proj(seg.from);
      const b = proj(seg.to);
      ctx.strokeStyle = `#${verdictColor(seg.verdict).toString(16).padStart(6, "0")}`;
      ctx.lineWidth = 6;
      ctx.lineCap = "round";
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
    }
  }
}

export function Viewport3D(props: Viewport3DProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const rendererRef = useRef<THREE.WebGLRenderer | null>(null);
  const sceneRef = useRef<THREE.Scene | null>(null);
  const cameraRef = useRef<THREE.PerspectiveCamera | null>(null);
  const dynamicGroupRef = useRef<THREE.Group | null>(null);
  const obstacleMeshesRef = useRef<Map<string, THREE.Object3D>>(new Map());
  const [renderMode, setRenderMode] = useState<"webgl" | "canvas2d">("webgl");
  const [size, setSize] = useState({ width: 640, height: 420 });

  const [internalPose, setInternalPose] = useState<CameraPose>(() => ({
    ...DEFAULT_POSE,
    ...props.initialPose,
  }));
  const pose = props.cameraPose ?? internalPose;
  const setPose = (next: CameraPose) => {
    if (props.onCameraPoseChange) props.onCameraPoseChange(next);
    else setInternalPose(next);
  };

  const poseRef = useRef(pose);
  poseRef.current = pose;
  const propsRef = useRef(props);
  propsRef.current = props;

  const [screenOverlay, setScreenOverlay] = useState<{
    waypoint: { x: number; y: number; visible: boolean } | null;
    from: { x: number; y: number; visible: boolean } | null;
    to: { x: number; y: number; visible: boolean } | null;
    pins: readonly {
      id: string;
      index: number;
      x: number;
      y: number;
      label: string;
      tone: ViewportPin["tone"];
    }[];
    witnessPoints: readonly {
      id: string;
      x: number;
      y: number;
      label: string;
      relation: "HIT" | "NEAR";
    }[];
  }>({ waypoint: null, from: null, to: null, pins: [], witnessPoints: [] });

  const [draggingWaypoint, setDraggingWaypoint] = useState(false);

  const syncOverlay = () => {
    const cam = cameraRef.current;
    const host = containerRef.current;
    if (!cam || !host) return;
    const rect = host.getBoundingClientRect();
    if (rect.width < 10 || rect.height < 10) return;
    const p = propsRef.current;
    const wp = p.waypoint ? projectToScreen(p.waypoint, cam, rect.width, rect.height) : null;
    const firstPt = p.activeRoute?.polyline[0];
    const lastPt = p.activeRoute?.polyline[p.activeRoute.polyline.length - 1];
    const from = firstPt ? projectToScreen(firstPt, cam, rect.width, rect.height) : null;
    const to = lastPt ? projectToScreen(lastPt, cam, rect.width, rect.height) : null;
    const pins = (p.pins ?? [])
      .map((pin) => {
        const s = projectToScreen(pin.position, cam, rect.width, rect.height);
        return s.visible
          ? { id: pin.id, index: pin.index, x: s.x, y: s.y, label: pin.label, tone: pin.tone }
          : null;
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);
    const witnessPoints = (p.witnesses ?? [])
      .slice(0, 4)
      .map((w) => {
        const s = projectToScreen(w.closestPoint, cam, rect.width, rect.height);
        return s.visible
          ? {
              id: w.obstacleId,
              x: s.x,
              y: s.y,
              label: `${w.relation} ${w.distanceFt <= 0 ? `${Math.abs(w.distanceFt).toFixed(2)}ft` : `+${w.distanceFt.toFixed(2)}ft`}`,
              relation: w.relation,
            }
          : null;
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);
    setScreenOverlay({ waypoint: wp, from, to, pins, witnessPoints });
  };

  useImperativeHandle(props.ref, () => ({
    exportPng: () => {
      const c = canvasRef.current;
      if (!c) return null;
      if (rendererRef.current && sceneRef.current && cameraRef.current) {
        rendererRef.current.render(sceneRef.current, cameraRef.current);
      }
      try {
        return c.toDataURL("image/png");
      } catch {
        return null;
      }
    },
    resetCamera: () => setPose({ ...DEFAULT_POSE, ...props.initialPose }),
  }));

  // Initialize Three.js WebGL renderer once (or clean fallback to Canvas 2D)
  useEffect(() => {
    const canvas = canvasRef.current;
    const host = containerRef.current;
    if (!canvas || !host) return;

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(40, 1.5, 0.2, 400);
    positionCamera(camera, poseRef.current);

    const ambient = new THREE.AmbientLight(0xffffff, 0.85);
    scene.add(ambient);
    const dir1 = new THREE.DirectionalLight(0xfffaf0, 0.9);
    dir1.position.set(28, 42, 30);
    scene.add(dir1);
    const dir2 = new THREE.DirectionalLight(0xd9e4f0, 0.35);
    dir2.position.set(-24, 18, -22);
    scene.add(dir2);

    const dynamicGroup = new THREE.Group();
    scene.add(dynamicGroup);

    sceneRef.current = scene;
    cameraRef.current = camera;
    dynamicGroupRef.current = dynamicGroup;

    let renderer: THREE.WebGLRenderer | null = null;
    try {
      renderer = new THREE.WebGLRenderer({
        canvas,
        antialias: true,
        alpha: false,
        preserveDrawingBuffer: true,
      });
      renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
      renderer.localClippingEnabled = true;
      rendererRef.current = renderer;
      setRenderMode("webgl");
    } catch {
      rendererRef.current = null;
      setRenderMode("canvas2d");
    }

    const ro = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      const w = Math.max(120, Math.floor(entry.contentRect.width));
      const h = Math.max(120, Math.floor(entry.contentRect.height));
      setSize({ width: w, height: h });
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      if (rendererRef.current) {
        rendererRef.current.setSize(w, h, false);
      } else {
        canvas.width = w;
        canvas.height = h;
      }
      if (rendererRef.current && sceneRef.current) {
        rendererRef.current.render(sceneRef.current, camera);
      } else {
        renderSoftwareFallback(canvas, camera, propsRef.current);
      }
      syncOverlay();
    });
    ro.observe(host);

    return () => {
      ro.disconnect();
      renderer?.dispose();
      rendererRef.current = null;
    };
  }, []);

  // Rebuild 3D geometry & re-render whenever scene state or camera pose changes
  useEffect(() => {
    const scene = sceneRef.current;
    const camera = cameraRef.current;
    const group = dynamicGroupRef.current;
    const canvas = canvasRef.current;
    if (!scene || !camera || !group || !canvas) return;

    scene.background = new THREE.Color(props.darkStage ? 0x181612 : 0xfbf8f1);
    positionCamera(camera, pose);

    // Clear dynamic children cleanly
    while (group.children.length > 0) {
      const child = group.children[0]!;
      group.remove(child);
    }
    obstacleMeshesRef.current.clear();

    // Clip planes if section box active
    const clipPlanes: THREE.Plane[] = [];
    if (props.clipBox) {
      const [minX, minY, minZ, maxX, maxY, maxZ] = props.clipBox;
      const minT = toThree([minX, maxY, minZ]);
      const maxT = toThree([maxX, minY, maxZ]);
      clipPlanes.push(
        new THREE.Plane(new THREE.Vector3(1, 0, 0), -minT.x),
        new THREE.Plane(new THREE.Vector3(-1, 0, 0), maxT.x),
        new THREE.Plane(new THREE.Vector3(0, 1, 0), -minT.y),
        new THREE.Plane(new THREE.Vector3(0, -1, 0), maxT.y),
        new THREE.Plane(new THREE.Vector3(0, 0, 1), -minT.z),
        new THREE.Plane(new THREE.Vector3(0, 0, -1), maxT.z),
      );
    }

    // Room floor plate & structural grid
    const gridHelper = new THREE.GridHelper(
      48,
      16,
      props.darkStage ? 0x433d33 : 0xbdb39f,
      props.darkStage ? 0x2a251e : 0xe2dacb,
    );
    gridHelper.position.set(0, 0.01, 0);
    group.add(gridHelper);

    // Room envelope frame
    group.add(makeWireBox(ROOM_BOUNDS, props.darkStage ? 0x4e473c : 0xc5bba8, 0.6));

    // Clip box wireframe indicator
    if (props.clipBox) {
      group.add(makeWireBox(props.clipBox, 0x3f6485, 0.7));
    }

    // Unloaded links veil (honest ADR 0042 translucent caution perimeter)
    if (props.showUnloadedVeil) {
      const veilBox: Aabb6 = [15.5, 7.5, 8.8, 38.5, 26.5, 13.6];
      group.add(makeWireBox(veilBox, 0x86662a, 0.55));
    }

    // Obstacles
    const witnessIds = new Set((props.witnesses ?? []).map((w) => w.obstacleId));
    const baseOpacity = props.contextOpacity ?? 0.86;
    for (const obs of props.obstacles) {
      if (props.visibleCategories && !props.visibleCategories.has(obs.category)) continue;
      const sx = Math.max(0.1, obs.box[3] - obs.box[0]);
      const sy = Math.max(0.1, obs.box[4] - obs.box[1]);
      const sz = Math.max(0.1, obs.box[5] - obs.box[2]);
      const geo = new THREE.BoxGeometry(sx, sz, sy);
      const isSelected = obs.id === props.selectedObstacleId;
      const isWitness = witnessIds.has(obs.id);
      const isKeepOut = obs.category === "Keep-Out";

      const color = isWitness
        ? 0xb3140a
        : isSelected
          ? 0x3f6485
          : categoryColor(obs.category, !!props.darkStage);
      const mat = new THREE.MeshStandardMaterial({
        color,
        roughness: 0.65,
        metalness: 0.08,
        transparent: true,
        opacity: isKeepOut ? 0.24 : isSelected ? 0.92 : isWitness ? 0.82 : baseOpacity * 0.72,
        clippingPlanes: clipPlanes,
      });
      const mesh = new THREE.Mesh(geo, mat);
      const center = toThree([
        (obs.box[0] + obs.box[3]) * 0.5,
        (obs.box[1] + obs.box[4]) * 0.5,
        (obs.box[2] + obs.box[5]) * 0.5,
      ]);
      mesh.position.copy(center);
      mesh.userData = { obstacleId: obs.id };

      const edgeMat = new THREE.LineBasicMaterial({
        color: isWitness ? 0xb3140a : isSelected ? 0x211d18 : props.darkStage ? 0xada393 : 0x564e42,
        transparent: true,
        opacity: isWitness || isSelected ? 0.95 : 0.42,
        clippingPlanes: clipPlanes,
      });
      const edges = new THREE.LineSegments(new THREE.EdgesGeometry(geo), edgeMat);
      mesh.add(edges);
      group.add(mesh);
      obstacleMeshesRef.current.set(obs.id, mesh);
    }

    // Optional BVH octree nodes
    if (props.bvhNodes && props.bvhNodes.length > 0) {
      for (const node of props.bvhNodes) {
        const col = node.leaf ? 0x4f7d55 : 0x3f6485;
        group.add(makeWireBox(node.box, col, node.leaf ? 0.75 : 0.35));
      }
    }

    // Optional coarse voxel grid overlay (Variant B)
    if (props.showVoxelGrid) {
      for (let x = 14; x <= 34; x += 2) {
        for (let y = 10; y <= 22; y += 2) {
          group.add(makeWireBox([x, y, 8.5, x + 2, y + 2, 10.5], 0x86662a, 0.28));
        }
      }
    }

    // Highlight specific witness box (Variant B discrepancy)
    if (props.highlightWitnessBox) {
      group.add(makeWireBox(props.highlightWitnessBox, 0xb3140a, 1.0));
    }

    // Ghost before polyline (Variant C /change-picture style)
    if (props.ghostPolyline && props.ghostPolyline.length >= 2) {
      const w = props.profile?.widthFt ?? 2.0;
      const h = props.profile?.heightFt ?? 1.33;
      for (let i = 0; i < props.ghostPolyline.length - 1; i++) {
        group.add(
          buildDuctSegmentMesh(
            props.ghostPolyline[i]!,
            props.ghostPolyline[i + 1]!,
            w,
            h,
            0x86662a,
            0.35,
            true,
          ),
        );
      }
    }

    // Secondary routes (subtle dashed-like thin lines)
    for (const r of props.secondaryRoutes ?? []) {
      if (r.id === props.activeRoute?.id) continue;
      const pts = r.polyline.map(toThree);
      const lineGeo = new THREE.BufferGeometry().setFromPoints(pts);
      const lineMat = new THREE.LineBasicMaterial({
        color: props.darkStage ? 0xada393 : 0x7c7365,
        transparent: true,
        opacity: 0.42,
      });
      group.add(new THREE.Line(lineGeo, lineMat));
    }

    // Active route 3D duct prisms + optional clearance envelope
    if (props.activeRoute) {
      const w = props.profile?.widthFt ?? 2.0;
      const h = props.profile?.heightFt ?? 1.33;
      const clr = props.profile?.clearanceFt ?? 0.33;
      for (const seg of props.activeRoute.segments) {
        const col = verdictColor(seg.verdict);
        group.add(buildDuctSegmentMesh(seg.from, seg.to, w, h, col, 0.92, false));
        if (props.showClearanceEnvelope) {
          group.add(
            buildDuctSegmentMesh(seg.from, seg.to, w + clr * 2, h + clr * 2, col, 0.16, true),
          );
        }
      }
    }

    // Waypoint 3D sphere + vertical drop guide
    if (props.waypoint) {
      const wpThree = toThree(props.waypoint);
      const sphere = new THREE.Mesh(
        new THREE.SphereGeometry(0.55, 16, 16),
        new THREE.MeshStandardMaterial({ color: 0x4f7d55, roughness: 0.35 }),
      );
      sphere.position.copy(wpThree);
      group.add(sphere);

      const dropGeo = new THREE.BufferGeometry().setFromPoints([
        wpThree,
        new THREE.Vector3(wpThree.x, 0, wpThree.z),
      ]);
      group.add(
        new THREE.Line(
          dropGeo,
          new THREE.LineBasicMaterial({ color: 0x4f7d55, transparent: true, opacity: 0.6 }),
        ),
      );
    }

    // Render frame
    if (rendererRef.current) {
      rendererRef.current.render(scene, camera);
    } else {
      renderSoftwareFallback(canvas, camera, props);
    }
    syncOverlay();
  }, [
    pose,
    size,
    props.obstacles,
    props.visibleCategories,
    props.activeRoute,
    props.secondaryRoutes,
    props.ghostPolyline,
    props.profile,
    props.waypoint,
    props.selectedObstacleId,
    props.witnesses,
    props.highlightWitnessBox,
    props.clipBox,
    props.bvhNodes,
    props.showVoxelGrid,
    props.showUnloadedVeil,
    props.showClearanceEnvelope,
    props.contextOpacity,
    props.darkStage,
    props.pins,
  ]);

  // Pointer orbit / pan / pick (N1: click selects without moving camera; N2: wheel never scrolls page)
  const dragRef = useRef<{
    mode: "orbit" | "pan";
    startX: number;
    startY: number;
    moved: boolean;
    startPose: CameraPose;
  } | null>(null);

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest("[data-waypoint-handle]")) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = {
      mode: e.shiftKey || e.button === 1 || e.button === 2 ? "pan" : "orbit",
      startX: e.clientX,
      startY: e.clientY,
      moved: false,
      startPose: { ...poseRef.current },
    };
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    const dx = e.clientX - drag.startX;
    const dy = e.clientY - drag.startY;
    if (Math.hypot(dx, dy) > 4) drag.moved = true;

    if (drag.mode === "orbit") {
      setPose({
        ...drag.startPose,
        azimuth: drag.startPose.azimuth - dx * 0.008,
        elevation: Math.max(0.08, Math.min(1.42, drag.startPose.elevation + dy * 0.007)),
      });
    } else {
      const scale = drag.startPose.distance * 0.0022;
      const cos = Math.cos(drag.startPose.azimuth);
      const sin = Math.sin(drag.startPose.azimuth);
      setPose({
        ...drag.startPose,
        target: [
          drag.startPose.target[0] - dx * cos * scale,
          drag.startPose.target[1] - dx * sin * scale,
          Math.max(1, Math.min(13, drag.startPose.target[2] + dy * scale)),
        ],
      });
    }
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    dragRef.current = null;
    if (!drag || drag.moved) return;

    // Click picking without camera jump (Surface Philosophy N1)
    const cam = cameraRef.current;
    const host = containerRef.current;
    if (!cam || !host) return;
    const rect = host.getBoundingClientRect();
    const ndc = new THREE.Vector2(
      ((e.clientX - rect.left) / rect.width) * 2 - 1,
      -((e.clientY - rect.top) / rect.height) * 2 + 1,
    );
    const raycaster = new THREE.Raycaster();
    raycaster.setFromCamera(ndc, cam);
    const meshes = [...obstacleMeshesRef.current.values()];
    const hits = raycaster.intersectObjects(meshes, false);

    if (props.pinMode && props.onAddPin) {
      if (hits.length > 0) {
        props.onAddPin(fromThree(hits[0]!.point));
        return;
      }
      const plane = new THREE.Plane(new THREE.Vector3(0, 1, 0), -9.6);
      const hitPt = new THREE.Vector3();
      if (raycaster.ray.intersectPlane(plane, hitPt)) {
        const w = fromThree(hitPt);
        props.onAddPin([
          Math.max(2, Math.min(46, w[0])),
          Math.max(2, Math.min(32, w[1])),
          Math.max(1, Math.min(13, w[2])),
        ]);
      }
      return;
    }

    if (props.onSelectObstacle) {
      if (hits.length > 0) {
        const id = hits[0]!.object.userData?.obstacleId as string | undefined;
        props.onSelectObstacle(id ?? null);
      } else {
        props.onSelectObstacle(null);
      }
    }
  };

  const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    const factor = e.deltaY > 0 ? 1.09 : 0.91;
    setPose({
      ...poseRef.current,
      distance: Math.max(16, Math.min(95, poseRef.current.distance * factor)),
    });
  };

  // Live draggable 3D waypoint handle (raycasts onto horizontal Z plane or vertical Z axis)
  const handleWaypointPointerDown = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (!props.waypoint || !props.onWaypointChange) return;
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    setDraggingWaypoint(true);
  };

  const handleWaypointPointerMove = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (!draggingWaypoint || !props.waypoint || !props.onWaypointChange) return;
    e.stopPropagation();
    const cam = cameraRef.current;
    const host = containerRef.current;
    if (!cam || !host) return;
    const rect = host.getBoundingClientRect();
    const ndc = new THREE.Vector2(
      ((e.clientX - rect.left) / rect.width) * 2 - 1,
      -((e.clientY - rect.top) / rect.height) * 2 + 1,
    );
    const raycaster = new THREE.Raycaster();
    raycaster.setFromCamera(ndc, cam);
    const hit = new THREE.Vector3();

    const dragZ = props.waypointDragAxis === "z" || e.shiftKey;
    if (dragZ) {
      const wpThree = toThree(props.waypoint);
      const camDir = new THREE.Vector3();
      cam.getWorldDirection(camDir);
      camDir.y = 0;
      if (camDir.lengthSq() < 0.001) camDir.set(0, 0, 1);
      camDir.normalize();
      const vPlane = new THREE.Plane().setFromNormalAndCoplanarPoint(camDir, wpThree);
      if (raycaster.ray.intersectPlane(vPlane, hit)) {
        const nextZ = Math.max(7.2, Math.min(12.8, Number(hit.y.toFixed(2))));
        props.onWaypointChange([props.waypoint[0], props.waypoint[1], nextZ]);
      }
    } else {
      const hPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), -props.waypoint[2]);
      if (raycaster.ray.intersectPlane(hPlane, hit)) {
        const world = fromThree(hit);
        props.onWaypointChange([
          Math.max(8, Math.min(40, world[0])),
          Math.max(4, Math.min(30, world[1])),
          props.waypoint[2],
        ]);
      }
    }
  };

  const handleWaypointPointerUp = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (!draggingWaypoint) return;
    e.stopPropagation();
    setDraggingWaypoint(false);
  };

  return (
    <div
      ref={containerRef}
      className="sn-viewport3d"
      data-dark={props.darkStage ? "true" : "false"}
      data-render-mode={renderMode}
      data-pin-mode={props.pinMode ? "true" : "false"}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onWheel={handleWheel}
      onContextMenu={(e) => e.preventDefault()}
    >
      <canvas ref={canvasRef} className="sn-viewport3d-canvas" />

      {/* Projected port & witness markers */}
      <div className="sn-viewport3d-overlay" aria-hidden="true">
        {screenOverlay.from?.visible && (
          <span
            className="sn-marker-tag"
            style={{ left: `${screenOverlay.from.x}px`, top: `${screenOverlay.from.y}px` }}
          >
            FROM
          </span>
        )}
        {screenOverlay.to?.visible && (
          <span
            className="sn-marker-tag"
            style={{ left: `${screenOverlay.to.x}px`, top: `${screenOverlay.to.y}px` }}
          >
            TO
          </span>
        )}
        {screenOverlay.witnessPoints.map((w) => (
          <span
            key={w.id}
            className="sn-witness-tag"
            data-tone={w.relation === "HIT" ? "alarm" : "caution"}
            style={{ left: `${w.x}px`, top: `${w.y}px` }}
          >
            {w.label}
          </span>
        ))}
        {screenOverlay.pins.map((pin) => (
          <span
            key={pin.id}
            className="sn-pin-badge"
            data-tone={pin.tone === "neutral" ? undefined : pin.tone}
            style={{ left: `${pin.x}px`, top: `${pin.y}px` }}
          >
            <strong>{pin.index}</strong>
            <span>{pin.label}</span>
          </span>
        ))}
      </div>

      {/* Interactive live 3D draggable waypoint handle */}
      {screenOverlay.waypoint?.visible && props.waypoint && props.onWaypointChange && (
        <button
          type="button"
          data-waypoint-handle="true"
          data-dragging={draggingWaypoint ? "true" : "false"}
          className="sn-waypoint-handle"
          style={{
            left: `${screenOverlay.waypoint.x}px`,
            top: `${screenOverlay.waypoint.y}px`,
          }}
          aria-label="Drag 3D routing waypoint (hold Shift to steer elevation Z)"
          onPointerDown={handleWaypointPointerDown}
          onPointerMove={handleWaypointPointerMove}
          onPointerUp={handleWaypointPointerUp}
        >
          <span className="sn-waypoint-ring" />
          <span className="sn-waypoint-label font-mono">
            WP ({props.waypoint[0].toFixed(1)}, {props.waypoint[1].toFixed(1)}, Z{" "}
            {props.waypoint[2].toFixed(1)}′)
          </span>
        </button>
      )}

      {/* Subtle corner HUD */}
      <div className="sn-viewport-hud">
        <span className="font-mono">
          {renderMode === "webgl" ? "WebGL 3D" : "2.5D Raster"} · Orbit drag · Shift+drag pan ·
          Wheel zoom
        </span>
        {props.caption && <span className="sn-viewport-caption">{props.caption}</span>}
      </div>
    </div>
  );
}
