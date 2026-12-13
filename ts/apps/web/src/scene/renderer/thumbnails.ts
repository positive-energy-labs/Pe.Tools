import { fitPlane, type PlaneAxis, type PlaneViewport } from "@pe/web-kernel/scene/plane";
import { resizeCamera, type Size } from "@pe/web-kernel/scene/projection";
import type { Bounds } from "@pe/web-kernel/scene/types";
import type * as THREE from "three";

export function createThumbnails(opts: {
  renderer: THREE.WebGLRenderer;
  canvas: HTMLCanvasElement;
  getSize: () => Size;
  getBounds: () => Bounds;
  getSubjectBounds: () => Bounds | null;
  getPlane: () => { axis: PlaneAxis; viewport: PlaneViewport } | null;
  getOrbitCamera: () => THREE.PerspectiveCamera | THREE.OrthographicCamera;
  getOrthoCamera: () => THREE.OrthographicCamera;
  placePlane: (axis: PlaneAxis, v: PlaneViewport, at: Size) => void;
  drawScene: (shown: THREE.Camera) => void;
  onRender: () => void;
}) {
  const {
    renderer,
    canvas,
    getSize,
    getBounds,
    getSubjectBounds,
    getPlane,
    getOrbitCamera,
    getOrthoCamera,
    placePlane,
    drawScene,
    onRender,
  } = opts;

  /** Thumbnails: an axis drawn at its fit; the axis shown large draws the 3D pose instead. */
  let thumbs: Partial<Record<PlaneAxis, HTMLCanvasElement | null>> = {};
  let stale = true;

  return {
    markStale() {
      stale = true;
    },
    setThumbs: (next: Partial<Record<PlaneAxis, HTMLCanvasElement | null>>) => {
      const axes = new Set([...Object.keys(thumbs), ...Object.keys(next)]) as Set<PlaneAxis>;
      if ([...axes].every((axis) => (thumbs[axis] ?? null) === (next[axis] ?? null))) return;
      thumbs = next;
      stale = true;
      onRender();
    },
    drawIfStale() {
      if (!stale) return;
      const size = getSize();
      const plane = getPlane();
      const camera = getOrbitCamera();
      const ortho = getOrthoCamera();
      const ratio = renderer.getPixelRatio();
      for (const axis of Object.keys(thumbs) as PlaneAxis[]) {
        const paper = thumbs[axis];
        const at = { width: paper?.clientWidth ?? 0, height: paper?.clientHeight ?? 0 };
        const ctx = paper?.getContext("2d");
        if (!paper || !ctx || !at.width || !at.height) continue;
        if (at.width > size.width || at.height > size.height) continue;
        paper.width = Math.round(at.width * ratio);
        paper.height = Math.round(at.height * ratio);
        renderer.setViewport(0, 0, at.width, at.height);
        if (plane?.axis === axis) {
          resizeCamera(camera, at.width / at.height);
          drawScene(camera);
          resizeCamera(camera, size.width / size.height);
        } else {
          placePlane(axis, fitPlane(axis, getSubjectBounds() ?? getBounds(), at), at);
          drawScene(ortho);
        }
        // The drawing buffer is still this frame's: copy its bottom-left corner out before compositing.
        ctx.drawImage(
          canvas,
          0,
          canvas.height - paper.height,
          paper.width,
          paper.height,
          0,
          0,
          paper.width,
          paper.height,
        );
      }
      renderer.setViewport(0, 0, size.width, size.height);
      if (plane) placePlane(plane.axis, plane.viewport, size);
      stale = false;
    },
  };
}
