import * as THREE from "three";
import { paintOf, SYSTEM_LIGHTNESS, type Look } from "./grounds.ts";
import { withLightness } from "./oklch.ts";
import type { Paint, PaintOf, SceneMeshes } from "./types.ts";

/** Stable in natural system order, independent of opening order: the first system takes rung 0,
 * the most legible. Stubs inherit an opened system's rung but never change the opened systems'. */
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

/** The paint's rung is a fixed OKLCH lightness for the theme, so a third system never drifts
 * toward white and no running step exists. Past the last rung systems share it. A kind's base
 * `l` (clamped to the rung band) replaces rung 0 and keeps the rung spacing above it. */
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

/** Batch alpha encodes the pass: zero context, negative stub, >1 envelope, else subject. */
export function surfaceAlpha(paint: Paint, look: Look) {
  if (paint.tier === "context") return 0;
  if (paint.tier === "envelope") return 1 + look.shell.opacity;
  return paint.tier === "stub"
    ? -Math.min(look.subject.stubOpacity, look.subject.opacity)
    : look.subject.opacity;
}
