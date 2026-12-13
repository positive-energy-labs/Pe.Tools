/**
 * Silhouettes, seams and creases, found in screen space from the element-id buffer (`id-pass.ts`):
 * a line where the element changes, where one element steps behind itself, or where its surface
 * folds past the crease angle. No edge geometry exists, so a 32-sided round duct gets the same
 * crisp outline as a box and same-hue ducts stay apart.
 *
 * The line lies on the surface that owns it (the higher kind, then the nearer), one pass over the
 * finished picture. A subject line darkens what is under it, so it is a darker tone of that
 * surface's own colour and never black; shell and context lines are their quiet inks. Each fades
 * exactly as its surface does, because the buffer carries the surface's drawn opacity.
 */
import * as THREE from "three";
import { FullScreenQuad } from "three/addons/postprocessing/Pass.js";
import type { IdBuffer } from "./id-pass";

const vertexShader = /* glsl */ `
void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }`;

const fragmentShader = /* glsl */ `
uniform sampler2D ids;
uniform sampler2D aux;
uniform highp sampler2D depth;
// Line weight in device px: how far a pixel looks for a different surface.
uniform int reach;
uniform float near, far;
uniform bool parallel;
// Feet one device px spans at view distance z: footprint.x * z + footprint.y.
uniform vec2 footprint;
// Per kind (subject, shell, context): the fold that draws a crease, the line's alpha, and the
// opacity that kind draws at in full, so a faded surface fades its lines with it.
uniform vec3 creaseCos, strength, solid;
uniform vec3 shellInk, contextInk;
const ivec2 STEP[4] = ivec2[4](ivec2(1, 0), ivec2(0, 1), ivec2(-1, 0), ivec2(0, -1));
/** A crease reads lighter than the outline it sits inside. */
const float CREASE = 0.7;

float distanceAt(ivec2 p) {
  float d = texelFetch(depth, p, 0).r;
  return parallel ? near + d * (far - near) : near * far / (far - d * (far - near));
}
// Shell and subject share one depth; context sits under both; no element is under everything.
float rank(float kind) { return kind > 0.6 ? 2.0 : kind > 0.25 ? 1.0 : 0.0; }

void main() {
  ivec2 last = textureSize(ids, 0) - 1;
  ivec2 p = ivec2(gl_FragCoord.xy);
  vec4 own = texelFetch(ids, p, 0);
  if (own.a == 0.0) discard;
  vec4 mine = texelFetch(aux, p, 0);
  vec3 normal = normalize(mine.xyz * 2.0 - 1.0);
  float z = distanceAt(p);
  int kind = own.a > 0.875 ? 0 : own.a > 0.6 ? 1 : 2;
  // The depth this surface's own slope explains across one step; a larger gap is a real step.
  float span = (footprint.x * z + footprint.y) * float(reach);
  float tilt = sqrt(max(1.0 - normal.z * normal.z, 0.0)) / max(normal.z, 0.1);
  float slack = span * (2.0 + 3.0 * tilt) + z * 0.002;
  float outline = 0.0, crease = 0.0;
  for (int i = 0; i < 4; i++) {
    ivec2 q = clamp(p + STEP[i] * reach, ivec2(0), last);
    vec4 other = texelFetch(ids, q, 0);
    float oz = distanceAt(q);
    if (other != own) {
      float a = rank(own.a), b = rank(other.a);
      if (a > b || (a == b && z <= oz)) outline = 1.0;
    } else if (oz - z > slack) {
      outline = 1.0;
    } else if (i < 2 && z - oz <= slack) {
      // One side of a fold draws it, so the crease is as thin as the outline. A grazing limb is
      // the outline's to draw: its normals turn too fast per pixel to mean a fold.
      vec3 n = normalize(texelFetch(aux, q, 0).xyz * 2.0 - 1.0);
      if (min(normal.z, n.z) > 0.12 && dot(normal, n) < creaseCos[kind]) crease = 1.0;
    }
  }
  float edge = max(outline, crease * CREASE);
  if (edge == 0.0) discard;
  float alpha = edge * strength[kind] * clamp(mine.a / max(solid[kind], 1e-3), 0.0, 1.0);
  gl_FragColor = vec4(kind == 0 ? vec3(0.0) : kind == 1 ? shellInk : contextInk, alpha);
  #include <colorspace_fragment>
}`;

export type EdgeLook = {
  /** Line weight in CSS px; zero draws no lines. */
  widthPx: number;
  /** Crease angle in degrees, line alpha, and full-surface opacity, per kind. */
  subject: { creaseDeg: number; alpha: number; opacity: number };
  shell: { creaseDeg: number; alpha: number; opacity: number; ink: THREE.Color };
  context: { creaseDeg: number; alpha: number; opacity: number; ink: THREE.Color };
};

export function createEdgePass(buffer: IdBuffer) {
  const material = new THREE.ShaderMaterial({
    uniforms: {
      ids: { value: buffer.ids },
      aux: { value: buffer.aux },
      depth: { value: buffer.depth },
      reach: { value: 1 },
      near: { value: 0.1 },
      far: { value: 1 },
      parallel: { value: false },
      footprint: { value: new THREE.Vector2() },
      creaseCos: { value: new THREE.Vector3() },
      strength: { value: new THREE.Vector3() },
      solid: { value: new THREE.Vector3(1, 1, 1) },
      shellInk: { value: new THREE.Color() },
      contextInk: { value: new THREE.Color() },
    },
    vertexShader,
    fragmentShader,
    transparent: true,
    depthTest: false,
    depthWrite: false,
  });
  const quad = new FullScreenQuad(material);
  const u = material.uniforms;
  let widthPx = 0;
  return {
    /** False while the look asks for no lines: the caller then skips the id passes too. */
    on: () => widthPx > 0,
    setLook(look: EdgeLook) {
      widthPx = look.widthPx;
      const kinds = [look.subject, look.shell, look.context] as const;
      const each = (of: (kind: (typeof kinds)[number]) => number) =>
        [of(kinds[0]), of(kinds[1]), of(kinds[2])] as const;
      u.creaseCos!.value.set(...each((k) => Math.cos((k.creaseDeg * Math.PI) / 180)));
      u.strength!.value.set(...each((k) => k.alpha));
      u.solid!.value.set(...each((k) => k.opacity));
      u.shellInk!.value.copy(look.shell.ink);
      u.contextInk!.value.copy(look.context.ink);
    },
    /** Composite the lines over the finished picture, under `camera`, at the bound viewport. */
    render(renderer: THREE.WebGLRenderer, camera: THREE.Camera) {
      const lens = camera as THREE.PerspectiveCamera | THREE.OrthographicCamera;
      const parallel = lens instanceof THREE.OrthographicCamera;
      u.reach!.value = Math.max(1, Math.round(widthPx * renderer.getPixelRatio()));
      u.near!.value = lens.near;
      u.far!.value = lens.far;
      u.parallel!.value = parallel;
      const height = Math.max(1, buffer.height());
      if (parallel) u.footprint!.value.set(0, (lens.top - lens.bottom) / lens.zoom / height);
      else
        u.footprint!.value.set(
          (2 * Math.tan((lens.getEffectiveFOV() * Math.PI) / 360)) / height,
          0,
        );
      quad.render(renderer);
    },
    dispose() {
      material.dispose();
      quad.dispose();
    },
  };
}
