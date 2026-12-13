import { browserHasDocument } from "@pe/web-kernel/shell/browser-address";
import * as THREE from "three";
import { LineMaterial } from "three/addons/lines/LineMaterial.js";
import { LineSegments2 } from "three/addons/lines/LineSegments2.js";
import { browserAddress } from "#/route/url";
import { ID_LAYER } from "../id-pass";

/** Opt-in timing marks (`?scenePerf`), including GPU completion rather than a bare RAF tick. */
export const timing = () => browserHasDocument() && browserAddress().searchParams.has("scenePerf");
export const mark = (phase: string, detail: Record<string, unknown> = {}) => {
  if (timing()) performance.mark(`scene:${phase}`, { detail });
};

/** Optional translucent faces share a pass after the subject has established occlusion depth. */
export const CONTEXT_LAYER = 5;
export const SHELL_LAYER = 6;
/** Stub fragments of the subject batch: depth-only pre-pass, then the once-per-pixel fill. */
export const STUB_LAYER = 7;

/** Every layer `drawScene` renders Lambert faces on alone (`shown.layers.set`): three only lights a
 * pass with the lights whose layers meet the camera's, so each one needs the lights. */
const LIT_FACE_LAYERS = [0, CONTEXT_LAYER, SHELL_LAYER, STUB_LAYER, ID_LAYER] as const;

export function mountCanvas(mount: HTMLElement, renderer: THREE.WebGLRenderer) {
  const canvas = renderer.domElement;
  canvas.setAttribute(
    "aria-label",
    "3D model. Drag orbits; Shift drag, right drag or two-finger scroll pans; wheel or pinch zooms to the cursor; double-click frames. Click an element to pick it. Right-click opens the element menu; choose a Revit action there, or B then X shows it in Revit.",
  );
  canvas.tabIndex = 0;
  canvas.className = "block size-full";
  mount.prepend(canvas);
  return canvas;
}

/** The scene's two lights, on every face-pass layer. */
export function sceneLights() {
  const hemisphere = new THREE.HemisphereLight();
  const sun = new THREE.DirectionalLight();
  sun.position.set(1, -1, 3);
  for (const light of [hemisphere, sun])
    for (const layer of LIT_FACE_LAYERS) light.layers.enable(layer);
  return { hemisphere, sun };
}

export function disposeTree(root: THREE.Object3D) {
  root.traverse((object) => {
    if (
      object instanceof THREE.Mesh ||
      object instanceof THREE.Line ||
      object instanceof THREE.Points
    ) {
      object.geometry.dispose();
      for (const m of [object.material].flat() as THREE.Material[]) m.dispose();
    }
  });
}

/** Pixel-width lines take the canvas size in CSS px. */
export function fitLines(root: THREE.Object3D, width: number, height: number) {
  root.traverse((object) => {
    if (object instanceof LineSegments2)
      (object.material as LineMaterial).resolution.set(width, height);
  });
}

function same16(a: Float64Array, b: readonly number[]): boolean {
  for (let i = 0; i < 16; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** Zero-allocation camera + viewport stamp. Replaces per-frame matrix stringification. */
export class CameraStamp {
  private readonly world = new Float64Array(16);
  private readonly proj = new Float64Array(16);
  private width = -1;
  private height = -1;
  private revision = -1;
  private valid = false;

  invalidate() {
    this.valid = false;
  }

  /** Returns true when camera matrices, dimensions, or revision differ from the stored stamp. */
  changed(camera: THREE.Camera, width: number, height: number, revision = 0): boolean {
    const w = camera.matrixWorld.elements;
    const p = camera.projectionMatrix.elements;
    if (
      this.valid &&
      this.revision === revision &&
      this.width === width &&
      this.height === height &&
      same16(this.world, w) &&
      same16(this.proj, p)
    )
      return false;
    this.world.set(w);
    this.proj.set(p);
    this.width = width;
    this.height = height;
    this.revision = revision;
    this.valid = true;
    return true;
  }
}
