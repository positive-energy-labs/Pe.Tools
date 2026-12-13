import {
  captureGestures,
  createWheelReader,
  pointerIntent,
  wheelPixels,
  wheelPlane,
} from "@pe/web-kernel/scene/gestures";
import type { Look } from "@pe/web-kernel/scene/grounds";
import {
  boundOrbit,
  boundsIncludingView,
  cameraBounds,
  cameraReturnProgress,
  fitDistance,
  fromControls,
  HALF_FOV_TAN,
  mixCameraBounds,
  rotateAbout,
  type CameraBounds,
  type OrbitViewport,
} from "@pe/web-kernel/scene/orbit";
import {
  boundPlane,
  frameRect,
  fromFrame,
  planeCentre,
  type PlaneAxis,
  type PlaneViewport,
} from "@pe/web-kernel/scene/plane";
import {
  newCamera,
  placeCamera,
  resizeCamera,
  viewHeight,
  type Size,
} from "@pe/web-kernel/scene/projection";
import type { Bounds } from "@pe/web-kernel/scene/types";
import * as THREE from "three";
import { createOrbitControls } from "../orbit-controls";

export type PlaneState = { axis: PlaneAxis; viewport: PlaneViewport };

export function createCameraRig(opts: {
  mount: HTMLElement;
  canvas: HTMLCanvasElement;
  wheelHost: HTMLElement;
  getBounds: () => Bounds;
  getLook: () => Look;
  getSize: () => Size;
  onRender: () => void;
  onThumbsStale: () => void;
}) {
  const { mount, canvas, wheelHost, getBounds, getLook, getSize, onRender, onThumbsStale } = opts;

  let camera = newCamera();
  const controls = createOrbitControls(camera, canvas);
  controls.enableDamping = false;
  controls.screenSpacePanning = true;
  // The scheme (gestures.ts): left orbits, middle and right pan, Shift+left pans (OrbitControls'
  // own modifier rule), the wheel and a pinch zoom toward the cursor.
  controls.mouseButtons = {
    LEFT: THREE.MOUSE.ROTATE,
    MIDDLE: THREE.MOUSE.PAN,
    RIGHT: THREE.MOUSE.PAN,
  };
  controls.zoomToCursor = true;
  // One stable picture listener also receives wheels over annotations and legends. OrbitControls'
  // canvas-only listener otherwise lets those pinches reach the browser's page zoom.
  const nativeWheel = (controls as unknown as { _onMouseWheel: (e: WheelEvent) => void })
    ._onMouseWheel;
  canvas.removeEventListener("wheel", nativeWheel);
  // OrbitControls cancels every contextmenu, which would starve the app's element menu (it skips a
  // cancelled press). Scene3D decides instead: a right-drag pan cancels, a right click passes.
  canvas.removeEventListener(
    "contextmenu",
    (controls as unknown as { _onContextMenu: EventListener })._onContextMenu,
  );

  let orbitPivot: readonly number[] | null = null;
  let rotating = false;
  const beforeTurn = camera.quaternion.clone();
  let constraining = false;
  let subjectBounds: Bounds | null = null;
  let limits: CameraBounds | null = null;
  let returning: {
    from: CameraBounds;
    to: CameraBounds;
    elapsed: number;
    last: number | null;
  } | null = null;
  const ortho = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.01, 1);
  let plane: PlaneState | null = null;

  const aspect = () => Math.max(mount.clientWidth, 1) / Math.max(mount.clientHeight, 1);
  const limitViewport = (v: OrbitViewport) => boundOrbit(v, getBounds(), limits, aspect());

  const placeViewport = (v: OrbitViewport) => {
    constraining = true;
    if ((v.projection === "parallel") !== camera instanceof THREE.OrthographicCamera) {
      camera = newCamera(aspect(), v.projection);
      controls.object = camera;
    }
    placeCamera(camera, v, getBounds(), aspect());
    controls.target.fromArray(v.pivot);
    controls.update();
    constraining = false;
  };

  function enforceCamera() {
    if (constraining) return;
    const now = fromControls(controls, getBounds());
    const next = limitViewport(now);
    if (
      Math.abs(Math.log(next.zoom / now.zoom)) < 1e-10 &&
      next.pivot.every((n, i) => Math.abs(n - now.pivot[i]!) < 1e-8)
    )
      return;
    placeViewport(next);
  }

  /** The orthographic camera showing `v` over a canvas of `at`, from the frame's +w side. */
  const placePlane = (axis: PlaneAxis, v: PlaneViewport, at: Size) => {
    v = boundPlane(axis, v, at, limits);
    const r = frameRect(axis, getBounds());
    const depth = r.w1 - r.w0 + Math.max(r.u1 - r.u0, r.v1 - r.v0) + 10;
    const u = (at.width / 2 - v.tx) / v.scale;
    const w = (v.ty - at.height / 2) / v.scale;
    Object.assign(ortho, {
      left: -at.width / 2,
      right: at.width / 2,
      top: at.height / 2,
      bottom: -at.height / 2,
      zoom: v.scale,
      far: depth * 3,
    });
    ortho.up.set(...fromFrame(axis, 0, 1, 0));
    ortho.position.set(...fromFrame(axis, u, w, r.w1 + depth));
    ortho.lookAt(...fromFrame(axis, u, w, r.w1));
    ortho.updateProjectionMatrix();
    ortho.updateMatrixWorld();
  };

  const turnStart = (event: PointerEvent) => {
    rotating = pointerIntent(event) === "orbit";
    beforeTurn.copy(camera.quaternion);
  };
  const turnEnd = () => {
    rotating = false;
  };
  const onOrbitChange = () => {
    if (constraining) return;
    if (rotating && orbitPivot) rotateAbout(camera, controls.target, orbitPivot, beforeTurn);
    enforceCamera();
    beforeTurn.copy(camera.quaternion);
  };
  canvas.addEventListener("pointerdown", turnStart, true);
  controls.addEventListener("end", turnEnd);
  controls.addEventListener("change", onOrbitChange);

  /** Every camera gesture, orbit or plane, as OrbitControls names them: start, change, end. */
  const moves = new THREE.EventDispatcher<
    Record<"start" | "change" | "end", object> & { bounds: { settled: boolean } }
  >();
  for (const type of ["start", "change", "end"] as const)
    controls.addEventListener(type, () => moves.dispatchEvent({ type }));
  controls.addEventListener("change", onRender);

  const returnInside = (v = fromControls(controls, getBounds())) => {
    if (!subjectBounds) return;
    const look = getLook();
    const bounds = getBounds();
    const to = cameraBounds(subjectBounds, look.camera.zoomOutFactor, look.camera.panMargin);
    const at = { width: Math.max(mount.clientWidth, 1), height: Math.max(mount.clientHeight, 1) };
    const planeOutside = plane && boundPlane(plane.axis, plane.viewport, at, to) !== plane.viewport;
    if (boundOrbit(v, bounds, to, aspect()) === v && !planeOutside) {
      limits = to;
      returning = null;
      return;
    }
    let from = boundsIncludingView(to, v, bounds, aspect());
    if (plane) {
      const [u, w] = planeCentre(plane.viewport, at);
      const rect = frameRect(plane.axis, subjectBounds);
      from = boundsIncludingView(
        from,
        {
          ...v,
          projection: "parallel",
          zoom:
            (2 *
              fitDistance(bounds) *
              HALF_FOV_TAN *
              Math.max(1, aspect()) *
              plane.viewport.scale) /
            Math.max(at.width, at.height),
          pivot: fromFrame(plane.axis, u, w, (rect.w0 + rect.w1) / 2),
        },
        bounds,
        aspect(),
      );
    }
    limits = from;
    returning = { from, to, elapsed: 0, last: null };
    onRender();
  };

  // The plane picture pans with any drag and zooms about the pointer; it publishes like a gesture.
  let panning: { x: number; y: number; id: number } | null = null;
  const planeDown = (event: PointerEvent) => {
    if (!plane) return;
    panning = { x: event.clientX, y: event.clientY, id: event.pointerId };
    moves.dispatchEvent({ type: "start" });
  };
  const planeMove = (event: PointerEvent) => {
    if (!plane || !panning || event.pointerId !== panning.id) return;
    const size = getSize();
    const v = plane.viewport;
    plane = {
      ...plane,
      viewport: boundPlane(
        plane.axis,
        {
          ...v,
          tx: v.tx + event.clientX - panning.x,
          ty: v.ty + event.clientY - panning.y,
        },
        size,
        limits,
      ),
    };
    panning = { ...panning, x: event.clientX, y: event.clientY };
    placePlane(plane.axis, plane.viewport, size);
    onRender();
    moves.dispatchEvent({ type: "change" });
  };
  const planeUp = (event: PointerEvent) => {
    if (!panning || event.pointerId !== panning.id) return;
    panning = null;
    moves.dispatchEvent({ type: "end" });
  };
  const reading = createWheelReader();
  const planeWheel = (event: WheelEvent) => {
    if (!plane) return;
    const size = getSize();
    const rect = canvas.getBoundingClientRect();
    plane = {
      ...plane,
      viewport: boundPlane(
        plane.axis,
        wheelPlane(
          plane.viewport,
          reading(event),
          event,
          event.clientX - rect.left,
          event.clientY - rect.top,
        ),
        size,
        limits,
      ),
    };
    placePlane(plane.axis, plane.viewport, size);
    onRender();
    moves.dispatchEvent({ type: "start" });
    moves.dispatchEvent({ type: "end" });
  };
  const wheel = (event: WheelEvent) => {
    // An inset with its own PanZoom already consumed this event.
    if (event.defaultPrevented) return;
    event.preventDefault();
    rotating = false;
    if (plane) return planeWheel(event);
    const intent = reading(event);
    if (intent !== "scroll") return nativeWheel(event);
    const { x, y } = wheelPixels(event);
    // Content follows the fingers: fingers up (deltaY > 0) moves the camera down the screen.
    camera.updateMatrixWorld();
    const right = new THREE.Vector3().setFromMatrixColumn(camera.matrix, 0);
    const up = new THREE.Vector3().setFromMatrixColumn(camera.matrix, 1);
    const perPx = viewHeight(camera, controls.target) / getSize().height;
    const move = right.multiplyScalar(x * perPx).add(up.multiplyScalar(-y * perPx));
    moves.dispatchEvent({ type: "start" });
    camera.position.add(move);
    controls.target.add(move);
    controls.update();
    moves.dispatchEvent({ type: "end" });
  };

  canvas.addEventListener("pointerdown", planeDown);
  window.addEventListener("pointermove", planeMove);
  window.addEventListener("pointerup", planeUp);
  const releaseGestures = captureGestures(wheelHost, wheel);

  return {
    moves,
    active: (): THREE.Camera => (plane ? ortho : camera),
    orbitCamera: () => camera,
    orthoCamera: () => ortho,
    planeState: () => plane,
    plane: (): PlaneViewport | null => plane?.viewport ?? null,
    subjectBounds: () => subjectBounds,
    orbitViewHeight: () => viewHeight(camera, controls.target),
    gestureSize: () => [getSize().height, viewHeight(camera, controls.target)] as const,
    viewport: (): OrbitViewport => fromControls(controls, getBounds()),
    limitViewport,
    placePlane,
    setOrbitPivot: (pivot: readonly number[] | null) => {
      orbitPivot = pivot;
    },
    setViewport: (v: OrbitViewport) => {
      placeViewport(limitViewport(v));
      if (plane) onThumbsStale();
      onRender();
    },
    recoverViewport: (v: OrbitViewport, priorPlane: PlaneState | null = null) => {
      plane = priorPlane;
      controls.enabled = !plane;
      returnInside(v);
      placeViewport(limitViewport(v));
      onRender();
    },
    setPlane: (next: PlaneState | null) => {
      if (next?.axis !== plane?.axis) onThumbsStale();
      const size = getSize();
      plane = next
        ? { ...next, viewport: boundPlane(next.axis, next.viewport, size, limits) }
        : null;
      controls.enabled = !plane;
      if (plane) placePlane(plane.axis, plane.viewport, size);
      onRender();
    },
    setSubjectBounds(next: Bounds | null) {
      const look = getLook();
      subjectBounds = next;
      limits = subjectBounds
        ? cameraBounds(subjectBounds, look.camera.zoomOutFactor, look.camera.panMargin)
        : null;
      returning = null;
    },
    returnInside,
    resize(size: Size) {
      resizeCamera(camera, size.width / size.height);
      if (plane) placePlane(plane.axis, plane.viewport, size);
    },
    /** Advances any bounds-return animation and enforces camera/plane limits. Returns true while animating. */
    step(startedMs: number, size: Size): boolean {
      let boundsSettled: boolean | null = null;
      if (returning) {
        const t = cameraReturnProgress(returning, startedMs, getLook().camera.returnMs);
        limits = mixCameraBounds(returning.from, returning.to, 1 - (1 - t) ** 3);
        if (t === 1) returning = null;
        boundsSettled = t === 1;
      }
      enforceCamera();
      if (plane) {
        plane.viewport = boundPlane(plane.axis, plane.viewport, size, limits);
        placePlane(plane.axis, plane.viewport, size);
      }
      if (boundsSettled !== null) moves.dispatchEvent({ type: "bounds", settled: boundsSettled });
      return returning !== null;
    },
    dispose() {
      controls.removeEventListener("change", onRender);
      controls.removeEventListener("change", onOrbitChange);
      controls.removeEventListener("end", turnEnd);
      controls.dispose();
      canvas.removeEventListener("pointerdown", planeDown);
      window.removeEventListener("pointermove", planeMove);
      window.removeEventListener("pointerup", planeUp);
      canvas.removeEventListener("pointerdown", turnStart, true);
      releaseGestures();
    },
  };
}
