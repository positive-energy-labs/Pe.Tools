import * as THREE from "three";
import { LineMaterial } from "three/addons/lines/LineMaterial.js";
import { LineSegments2 } from "three/addons/lines/LineSegments2.js";
import { LineSegmentsGeometry } from "three/addons/lines/LineSegmentsGeometry.js";
import { paintOf, SYSTEM_LIGHTNESS, type Look } from "./grounds.ts";
import { withLightness } from "./oklch.ts";
import type { Paint, PaintOf, SceneInstance, SceneMeshes } from "./types.ts";
import { instancePositions, primitiveEdges } from "./primitives.ts";

export function systemPaint(meshes: SceneMeshes, base: PaintOf): PaintOf {
  const paints = new Map(meshes.instances.map((i) => [i.key, paintOf(i, base)]));
  const classes = new Map<string, Set<string>>();
  const colourClass = (p: Paint) => p.kind;
  for (const p of paints.values()) {
    const key = colourClass(p);
    if (p.tier !== "subject" || !p.key || key === undefined) continue;
    const names = classes.get(key) ?? new Set<string>();
    names.add(p.key);
    classes.set(key, names);
  }
  const variants = new Map<string, Map<string, number>>();
  for (const [key, names] of classes)
    variants.set(
      key,
      new Map(
        [...names]
          .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
          .map((name, n) => [name, n]),
      ),
    );
  return (i) => {
    const p = paints.get(i.key) ?? paintOf(i, base);
    const variant = variants.get(colourClass(p) ?? "")?.get(p.key ?? "");
    return variant !== undefined && p.tier !== "context" && p.tier !== "envelope"
      ? { ...p, variant }
      : p;
  };
}

export function routeColour(colour: THREE.Color, paint: Paint, dark: boolean, baseL?: number) {
  const rungs = SYSTEM_LIGHTNESS[dark ? "dark" : "light"];
  const lo = Math.min(...rungs),
    hi = Math.max(...rungs);
  const rung = paint.variant === undefined ? undefined : Math.min(paint.variant, rungs.length - 1);
  if (baseL === undefined)
    return rung === undefined ? colour.clone() : withLightness(colour, rungs[rung]!);
  const l = baseL + (rung === undefined ? 0 : rungs[rung]! - rungs[0]!);
  return withLightness(colour, Math.min(hi, Math.max(lo, l)));
}

export function surfaceAlpha(paint: Paint, look: Look) {
  if (paint.tier === "context") return 0;
  if (paint.tier === "envelope") return 1 + look.shell.opacity;
  return paint.tier === "stub"
    ? -Math.min(look.subject.stubOpacity, look.subject.opacity)
    : look.subject.opacity;
}

export function surfaceEdges(
  meshes: SceneMeshes,
  allocated: (buffers: ArrayBufferLike[]) => void = () => {},
) {
  const cache = new Map<SceneInstance, { angle: number; positions: Float32Array }>();
  return (instance: SceneInstance, angle: number) => {
    if (instance.primitive) return primitiveEdges(instance.primitive, angle);
    const hit = cache.get(instance);
    if (hit?.angle === angle) return hit.positions;
    const geometry = new THREE.BufferGeometry().setAttribute(
      "position",
      new THREE.BufferAttribute(instancePositions(meshes, instance).slice(), 3),
    );
    const edges = new THREE.EdgesGeometry(geometry, angle);
    const positions = new Float32Array(edges.getAttribute("position").array);
    edges.dispose();
    geometry.dispose();
    cache.set(instance, { angle, positions });
    allocated([...cache.values()].map((entry) => entry.positions.buffer));
    return positions;
  };
}

export function routeLines(positions: number[], color: THREE.Color, look: Look) {
  const line = new LineSegments2(
    new LineSegmentsGeometry().setPositions(positions),
    new LineMaterial({
      color,
      linewidth: look.routes.edgeWidth,
      opacity: look.routes.edgeOpacity,
      transparent: true,
      depthWrite: false,
      fog: false,
    }),
  );
  line.renderOrder = 2;
  return line;
}

export function shellLines(positions: number[], color: THREE.Color, look: Look) {
  const line = new LineSegments2(
    new LineSegmentsGeometry().setPositions(positions),
    new LineMaterial({
      color,
      linewidth: look.shell.edgeWidth,
      opacity: look.shell.edgeOpacity,
      transparent: true,
      depthWrite: false,
      fog: true,
    }),
  );
  line.renderOrder = 2;
  return line;
}
