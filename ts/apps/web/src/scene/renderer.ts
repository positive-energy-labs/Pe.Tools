import { browserHasDocument } from "@pe/web-kernel/shell/browser-address";
/** Scene3D's imperative renderer. Batch vertices are bounds-centred to preserve float32 fidelity;
 * camera poses, layers and picks stay in world feet. One swappable orbit camera (perspective or
 * parallel) drives OrbitControls; an axis picture swaps in an orthographic camera that only pans
 * and zooms. Thumbnails reuse this context only when stale. Callers author polygon cuts or typed
 * world-foot sections; drawing and picking consume the same clip volume. */
import { browserAddress } from "#/route/url";
import * as THREE from "three";
import type { PreparedGeometry } from "./prepare-geometry";
import { planPaint, type ScenePlan } from "./scene-plan";
import { SceneMeshes } from "@pe/web-kernel/scene/types";
import { instancePositions, primitiveMatrix } from "@pe/web-kernel/scene/primitives";
import { LineMaterial } from "three/addons/lines/LineMaterial.js";
import { LineSegments2 } from "three/addons/lines/LineSegments2.js";
import { createGlow, GLOW_LAYER, OCCLUDER_LAYER } from "./glow";
import { createDamageBatch } from "./damage-batch";
import { createMarkBatch } from "./mark-batch";
import { createOutline, OUTLINE_LAYER, veilOutline } from "./outline";
import { attentionColours, attentionMark, type AttentionMark } from "./attention";
import {
  CONTEXT_CREASE_DEG,
  GROUND_MATERIAL,
  LOOK,
  OUTLINE_CHANNEL,
  paintOf,
  sceneGrounds,
  type Look,
} from "@pe/web-kernel/scene/grounds";
import {
  setVeilField,
  setVeilLook,
  veilMaterial,
  veilDistance,
  veilUniforms,
  type VeilField,
} from "./veil";
import {
  captureGestures,
  createWheelReader,
  pointerIntent,
  wheelPixels,
  wheelPlane,
} from "@pe/web-kernel/scene/gestures";
import { pixelAt, rayAt } from "./picking";
import { FaceBatches, isGhost, prepareFaceBatches, uploadFaceBatches } from "./face-batches";
import { createIdBuffer, ID_LAYER, idUniforms, writeElementIds, type ElementCode } from "./id-pass";
import { createEdgePass } from "./edge-pass";
import { layerSignature } from "./layer-signature";
import { contextVisible } from "./context";
import { clipContains, rebaseCaps, rebaseClip, sectionPlanes } from "@pe/web-kernel/scene/section";
import { sectionCaps } from "./section-caps";
import { createOrbitControls } from "./orbit-controls";
import {
  center,
  fromControls,
  rotateAbout,
  boundsOfInstances,
  cameraBounds,
  boundOrbit,
  boundsIncludingView,
  mixCameraBounds,
  cameraReturnProgress,
  fitDistance,
  HALF_FOV_TAN,
  type CameraBounds,
  type OrbitViewport,
} from "@pe/web-kernel/scene/orbit";
import {
  fitPlane,
  frameRect,
  fromFrame,
  boundPlane,
  planeCentre,
  type PlaneAxis,
  type PlaneViewport,
} from "@pe/web-kernel/scene/plane";
import {
  newCamera,
  placeCamera,
  resizeCamera,
  viewHeight,
  projectThrough,
  rayThrough,
  type Project,
  type Ray,
  type Size,
} from "@pe/web-kernel/scene/projection";
import { setDamageHue } from "@pe/web-kernel/scene/damage";
import { kindHue, kindL } from "@pe/web-kernel/scene/kinds";
import { routeColour, surfaceAlpha } from "@pe/web-kernel/scene/surfaces";
import type {
  IssueState,
  IssueTarget,
  Layer3D,
  LayerFrame,
  Kinds,
  Paint as InstancePaint,
  PaintOf,
  Pick,
  SceneInstance,
  ClipVolume,
  ColourMode,
  ContextMode,
} from "@pe/web-kernel/scene/types";

/** Opt-in timing marks (`?scenePerf`), including GPU completion rather than a bare RAF tick. */
const timing = () => browserHasDocument() && browserAddress().searchParams.has("scenePerf");
const mark = (phase: string, detail: Record<string, unknown> = {}) => {
  if (timing()) performance.mark(`scene:${phase}`, { detail });
};

/** Optional translucent faces share a pass after the subject has established occlusion depth. */
const CONTEXT_LAYER = 5;
const SHELL_LAYER = 6;
/** Stub fragments of the subject batch: depth-only pre-pass, then the once-per-pixel fill. */
const STUB_LAYER = 7;
/** Every layer `drawScene` renders Lambert faces on alone (`shown.layers.set`): three only lights a
 * pass with the lights whose layers meet the camera's, so each one needs the lights. */
const LIT_FACE_LAYERS = {
  subject: 0,
  context: CONTEXT_LAYER,
  shell: SHELL_LAYER,
  stub: STUB_LAYER,
  // Unlit data, but the same light set keeps the id passes on the picture's compiled program.
  ids: ID_LAYER,
} as const;

/** The scene's two lights, on every face-pass layer. */
function sceneLights() {
  const hemisphere = new THREE.HemisphereLight();
  const sun = new THREE.DirectionalLight();
  sun.position.set(1, -1, 3);
  for (const light of [hemisphere, sun])
    for (const layer of Object.values(LIT_FACE_LAYERS)) light.layers.enable(layer);
  return { hemisphere, sun };
}
/** Points per axis polygon the shader reads; `space/state.ts` packs its cuts against it. */
const CLIP_POINTS = 64;

const clipping = `
varying vec3 vClipPosition;
uniform vec4 clipPolygon[${(3 * CLIP_POINTS) / 2}];
uniform int clipCount[3];
uniform int clipKeep[3];
uniform vec4 sectionPlane[6];
uniform int sectionCount;
vec2 clipPoint(int a, int i) {
  vec4 q = clipPolygon[a * ${CLIP_POINTS / 2} + i / 2];
  return (i % 2 == 0) ? q.xy : q.zw;
}
vec2 frameOf(int a, vec3 p) { return a == 0 ? p.xy : a == 1 ? vec2(-p.x, p.z) : p.yz; }
void sceneClip() {
  for (int i = 0; i < 6; i++) {
    if (i >= sectionCount) break;
    if (dot(sectionPlane[i].xyz, vClipPosition) + sectionPlane[i].w < -0.000001) discard;
  }
  for (int a = 0; a < 3; a++) {
    int n = clipCount[a];
    if (n < 3) continue;
    vec2 q = frameOf(a, vClipPosition);
    bool inside = false;
    for (int i = 0; i < ${CLIP_POINTS}; i++) {
      if (i >= n) break;
      vec2 A = clipPoint(a, i), B = clipPoint(a, i == 0 ? n - 1 : i - 1);
      if ((A.y > q.y) != (B.y > q.y) && q.x < (B.x - A.x) * (q.y - A.y) / (B.y - A.y) + A.x)
        inside = !inside;
    }
    if (inside != (clipKeep[a] == 1)) discard;
  }
}`;

/** The pointer within this many px of an issue mark is reaching for it (a pre-hover cue). */
const REACH_PX = 24;
/** Outlines are drawn for at most this many elements per mark; past it the fill alone carries it. */
const OUTLINED = 120;
const BOX_EDGES = [
  [0, 1],
  [2, 3],
  [4, 5],
  [6, 7],
  [0, 2],
  [1, 3],
  [4, 6],
  [5, 7],
  [0, 4],
  [1, 5],
  [2, 6],
  [3, 7],
] as const;
type Mark = AttentionMark;

const NO_KEYS: ReadonlySet<string> = new Set();
/** The keys in exactly one of two sets: what a selection or lighting change actually touches. */
function* changedKeys(a: ReadonlySet<string>, b: ReadonlySet<string>) {
  if (a === b) return;
  for (const key of a) if (!b.has(key)) yield key;
  for (const key of b) if (!a.has(key)) yield key;
}
const sameKeys = (a: ReadonlySet<string> | null, b: ReadonlySet<string> | null) =>
  a === b || (!!a && !!b && a.size === b.size && changedKeys(a, b).next().done === true);
const samePaint = (a: InstancePaint, b: InstancePaint) =>
  a.tier === b.tier &&
  a.kind === b.kind &&
  a.key === b.key &&
  a.variant === b.variant &&
  !a.neighbour === !b.neighbour;
/** The twelve edges of a unit box, as corner index pairs (bit n = the +half on axis n). */
const GHOST_EDGES = [0, 1, 2, 3, 4, 5, 6, 7, 0, 2, 1, 3, 4, 6, 5, 7, 0, 4, 1, 5, 2, 6, 3, 7];

export function createRenderer(mount: HTMLElement, initialMeshes: SceneMeshes, wheelHost = mount) {
  let meshes = new SceneMeshes(new Float32Array(), initialMeshes.bounds, []);
  const measuring = timing();
  mark("build-start", { instances: meshes.instances.length });
  const renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  let look: Look = LOOK.read();
  let grounds = sceneGrounds(mount, look);
  let attention = attentionColours(mount);
  // Shared by reference with the outline pass and the fog: re-tinted in place, never replaced.
  const { ground, ink } = grounds;
  const isDark = () => ground.getHSL({ h: 0, s: 0, l: 0 }).l < 0.5;
  renderer.setClearColor(ground);
  const canvas = renderer.domElement;
  canvas.setAttribute(
    "aria-label",
    "3D model. Drag orbits; Shift drag, right drag or two-finger scroll pans; wheel or pinch zooms to the cursor; double-click frames. Click an element to pick it. Right-click opens the element menu; choose a Revit action there, or B then X shows it in Revit.",
  );
  canvas.tabIndex = 0;
  canvas.className = "block size-full";
  mount.prepend(canvas);
  const outline = createOutline(renderer, attention, ground);

  let bounds = meshes.bounds;
  const origin = new THREE.Vector3(...center(bounds));
  const scene = new THREE.Scene();
  const { hemisphere, sun } = sceneLights();
  scene.add(hemisphere);
  scene.add(sun);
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
  let orbitPivot: readonly number[] | null = null;
  let rotating = false;
  const beforeTurn = camera.quaternion.clone();
  const turnStart = (event: PointerEvent) => {
    rotating = pointerIntent(event) === "orbit";
    beforeTurn.copy(camera.quaternion);
  };
  const turnEnd = () => {
    rotating = false;
  };
  canvas.addEventListener("pointerdown", turnStart, true);
  controls.addEventListener("end", turnEnd);
  controls.addEventListener("change", () => {
    if (constraining) return;
    if (rotating && orbitPivot) rotateAbout(camera, controls.target, orbitPivot, beforeTurn);
    enforceCamera();
    beforeTurn.copy(camera.quaternion);
  });
  // OrbitControls cancels every contextmenu, which would starve the app's element menu (it skips a
  // cancelled press). Scene3D decides instead: a right-drag pan cancels, a right click passes.
  canvas.removeEventListener(
    "contextmenu",
    (controls as unknown as { _onContextMenu: EventListener })._onContextMenu,
  );
  /** Every camera gesture, orbit or plane, as OrbitControls names them: start, change, end. */
  const moves = new THREE.EventDispatcher<
    Record<"start" | "change" | "end", object> & { bounds: { settled: boolean } }
  >();
  for (const type of ["start", "change", "end"] as const)
    controls.addEventListener(type, () => moves.dispatchEvent({ type }));
  const ortho = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.01, 1);
  let plane: { axis: PlaneAxis; viewport: PlaneViewport } | null = null;
  const active = (): THREE.Camera => (plane ? ortho : camera);
  let subjectBounds: ReturnType<typeof boundsOfInstances> = null;
  let limits = subjectBounds
    ? cameraBounds(subjectBounds, look.camera.zoomOutFactor, look.camera.panMargin)
    : null;
  let returning: {
    from: CameraBounds;
    to: CameraBounds;
    elapsed: number;
    last: number | null;
  } | null = null;
  let constraining = false;
  const aspect = () => Math.max(mount.clientWidth, 1) / Math.max(mount.clientHeight, 1);
  const limitViewport = (v: OrbitViewport) => boundOrbit(v, bounds, limits, aspect());
  const placeViewport = (v: OrbitViewport) => {
    constraining = true;
    if ((v.projection === "parallel") !== camera instanceof THREE.OrthographicCamera) {
      camera = newCamera(aspect(), v.projection);
      controls.object = camera;
    }
    placeCamera(camera, v, bounds, aspect());
    controls.target.fromArray(v.pivot);
    controls.update();
    constraining = false;
  };
  function enforceCamera() {
    if (constraining) return;
    const now = fromControls(controls, bounds);
    const next = limitViewport(now);
    if (
      Math.abs(Math.log(next.zoom / now.zoom)) < 1e-10 &&
      next.pivot.every((n, i) => Math.abs(n - now.pivot[i]!) < 1e-8)
    )
      return;
    placeViewport(next);
  }
  const returnInside = (v = fromControls(controls, bounds)) => {
    if (!subjectBounds) return;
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
    render();
  };

  const uniforms = {
    sceneOrigin: { value: origin },
    clipPolygon: { value: new Float32Array(3 * CLIP_POINTS * 2) as Float32Array },
    clipCount: { value: [0, 0, 0] },
    clipKeep: { value: [1, 1, 1] },
    sectionPlane: { value: new Float32Array(24) },
    sectionCount: { value: 0 },
  };
  let clipVolume: ClipVolume | null | undefined;
  let clipStamp = "";
  const caps = new Map<number, THREE.Mesh<THREE.BufferGeometry, THREE.MeshLambertMaterial>>();
  let capStamp = "";
  const material = new THREE.MeshLambertMaterial({ ...GROUND_MATERIAL, side: THREE.DoubleSide });
  const applyClip = (target: THREE.Material) => {
    if (target.userData.sceneClipped) return;
    target.userData.sceneClipped = true;
    const before = target.onBeforeCompile;
    target.onBeforeCompile = (shader, renderer) => {
      before.call(target, shader, renderer);
      Object.assign(shader.uniforms, uniforms);
      shader.vertexShader =
        `uniform vec3 sceneOrigin;\nvarying vec3 vClipPosition;\n${shader.vertexShader}`.replace(
          "#include <fog_vertex>",
          "#include <fog_vertex>\nvClipPosition = (inverse(viewMatrix) * mvPosition).xyz - sceneOrigin;",
        );
      shader.fragmentShader = `${clipping}\n${shader.fragmentShader}`.replace(
        "#include <fog_fragment>",
        "sceneClip();\n#include <fog_fragment>",
      );
    };
    const key = target.customProgramCacheKey.bind(target);
    target.customProgramCacheKey = () => `${key()}|scene-clip-world-v3`;
  };
  applyClip(material);
  const veil = veilUniforms();
  let contextRadiusFt: number | undefined;
  /** The Context dial: off draws nothing, lines the creases alone, glass creases plus the pane. */
  let contextMode: ContextMode = "glass";
  veilMaterial(material, veil, "tier");
  // The same fragments that draw an element also name it (`id-pass.ts`): picking and the edge
  // pass read that buffer, so both follow the cuts, the fade and visibility by construction.
  const idState = idUniforms();
  writeElementIds(material, idState);
  const ids = createIdBuffer(renderer);
  const edges = createEdgePass(ids);
  /** Bumped by whatever changes which element holds a pixel, apart from the camera and size. */
  let idsRevision = 0;
  let idsKey = "";
  // A context bounds proxy is a ghost: hairline box edges, faded per fragment by the veil field.
  // True context shapes get their lines from the edge pass like everything else.
  const contextMaterial = new THREE.LineBasicMaterial({
    color: grounds.ink,
    transparent: true,
    opacity: look.veil.lineAlpha,
    depthWrite: false,
  });
  applyClip(contextMaterial);
  veilMaterial(contextMaterial, veil, "line");
  let batch = new FaceBatches(undefined, undefined, []);
  const glow = createGlow(renderer);
  /** The occluded-mark alpha every highlight shares (`LOOK.depth.occludedAlpha`). */
  const occluded = { value: look.depth.occludedAlpha };
  /** What a look change re-applies besides instance tints: ground, lights, fog, veil, passes. */
  const applyStage = () => {
    setDamageHue(grounds.damage);
    renderer.setClearColor(ground);
    hemisphere.color.copy(grounds.lights.sky);
    hemisphere.groundColor.copy(grounds.lights.floor);
    hemisphere.intensity = look.lights.hemisphere;
    sun.color.copy(grounds.lights.sun);
    sun.intensity = look.lights.sunIntensity;
    // The veil is the only fade (element-anchored); there is no camera-depth fog. One reach:
    // the page's Nearby radius is the veil far edge and the stub fade.
    setVeilLook(veil, look.veil, contextRadiusFt);
    veil.subjectRim.value = look.depth.rim;
    veil.stubEndAlpha.value = look.subject.stubEndAlpha;
    veil.stubContext.value.copy(grounds.context);
    contextMaterial.color.copy(ink);
    contextMaterial.opacity = look.veil.lineAlpha;
    attention = attentionColours(mount);
    outline.setColours(attention);
    outline.setWidths(look.outline);
    outline.setOccluded(look.depth.occludedAlpha, look.depth.occludedWidth);
    occluded.value = look.depth.occludedAlpha;
    glow.setLook(look.glow);
    edges.setLook({
      widthPx: look.routes.edgeWidth,
      subject: {
        creaseDeg: look.routes.edgeAngle,
        alpha: look.routes.edgeOpacity,
        opacity: look.subject.opacity,
      },
      shell: {
        creaseDeg: look.shell.edgeAngle,
        alpha: look.shell.edgeOpacity,
        opacity: look.shell.opacity,
        ink: grounds.shell,
      },
      context: {
        creaseDeg: CONTEXT_CREASE_DEG,
        alpha: look.veil.lineAlpha,
        opacity: veil.veilFill.value,
        ink,
      },
    });
    idsRevision++;
  };
  applyStage();
  const byId: SceneInstance[] = [];
  let paintBy: PaintOf | undefined;
  const paints: InstancePaint[] = [];
  /** Kind picks the hue; "mono" or a table without the kind or `unknown` is the subject ink. */
  let kinds: Kinds = {};
  let colourMode: ColourMode = "firm";
  let huesStamp = "";
  const subjectHue = (p: InstancePaint) =>
    (colourMode === "firm" ? kindHue(kinds, p.kind) : undefined) ?? grounds.subject;
  const subjectL = (p: InstancePaint) => (colourMode === "firm" ? kindL(kinds, p.kind) : undefined);
  const tint = (id: number, mark: Mark | null = null) => {
    const paint = paints[id]!;
    // Highlighting changes ink only. Promoting a floor to subject made it fully opaque.
    const { tier } = paint;
    const color = routeColour(
      tier === "envelope"
        ? grounds.shell
        : tier === "context"
          ? grounds.context
          : tier === "obstacle"
            ? grounds.obstacle
            : subjectHue(paint),
      paint,
      isDark(),
      tier === "subject" || tier === "stub" ? subjectL(paint) : undefined,
    );
    if (tier === "stub") color.lerp(ground, look.subject.stubGroundMix);
    // F10 supersedes the hue-preserving lift for attention only; rest and alarm keep their meaning.
    if (mark) color.copy(attention[mark]);
    const alpha = surfaceAlpha(paint, look);
    batch.setColorAt(id, new THREE.Vector4(color.r, color.g, color.b, alpha));
    const cap = caps.get(id);
    if (cap) {
      cap.material.color.copy(color);
      cap.material.opacity = alpha;
    }
  };
  let field: VeilField;
  // Viewport construction has no membership work. Replacements are prepared off-thread below.
  field = { data: new Uint8Array([255]), dims: [1, 1, 1], min: [0, 0, 0], cellFt: 1 };
  setVeilField(veil, field);

  let frame = 0;
  let sizePending = false;
  let size: Size = { width: 1, height: 1 };
  /** Told after a frame whose camera or size moved, so DOM over the canvas follows it. */
  let onFrame: ((project: Project, size: Size, ray: Ray) => void) | null = null;
  let framed = "";
  const tell = () => {
    if (!onFrame) return;
    const shown = active();
    const key = `${shown.matrixWorld.elements.join()}|${shown.projectionMatrix.elements.join()}|${size.width}x${size.height}`;
    if (key === framed) return;
    framed = key;
    onFrame(projectThrough(shown, size), size, rayThrough(shown, size));
  };
  /** The orthographic camera showing `v` over a canvas of `at`, from the frame's +w side. */
  const place = (axis: PlaneAxis, v: PlaneViewport, at: Size) => {
    v = boundPlane(axis, v, at, limits);
    const r = frameRect(axis, bounds);
    const depth = r.w1 - r.w0 + Math.max(r.u1 - r.u0, r.v1 - r.v0) + 10;
    const u = (at.width / 2 - v.tx) / v.scale,
      w = (v.ty - at.height / 2) / v.scale;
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
  /** Thumbnails: an axis drawn at its fit; the axis shown large draws the 3D pose instead. */
  let thumbs: Partial<Record<PlaneAxis, HTMLCanvasElement | null>> = {};
  let thumbsStale = true;
  let hasContext = false;
  let hasShell = false;
  let hasStub = false;
  // The 2026-10-26 ruling supersedes subject-over-context compositing: front context tints
  // the subject, while rear context fails its depth test. Translucent duct fill still occludes
  // equipment edges; opacity is not permission to draw those edges through a duct.
  /** Depth of real subject geometry, no colour, into the bound target: the one occluder set every
   * highlight tests against. The batch material keeps section cuts and per-element visibility;
   * context and envelopes discard in this pass, so translucent context never occludes a mark. */
  const seedOccluders = (shown: THREE.Camera) => {
    const layers = shown.layers.mask;
    material.colorWrite = false;
    material.depthWrite = true;
    // Translucent stubs never occlude a mark, like context: a wrapped subject's hover must show.
    shown.layers.set(OCCLUDER_LAYER);
    veil.scenePass.value = 1;
    renderer.render(scene, shown);
    material.colorWrite = true;
    shown.layers.mask = layers;
  };
  // `overlay` (highlight and damage composites) lands last. EXCEPTION to "front context tints a
  // highlight once like any subject": composited before the context pass, stacked context
  // (5+ faces) muted the selection ring to invisible (proto-3d-20261026 after-sa19-*-selected).
  // Kept: the highlight still obeys subject depth (`seedOccluders`); context never occludes it.
  const glass = (depthWrite: boolean) => {
    material.depthWrite = depthWrite;
    caps.forEach((cap) => {
      cap.material.depthWrite = depthWrite;
    });
  };
  /** Glass only: the allocated target, sized to the drawing buffer; null until first glass frame. */
  let contextDepth: THREE.WebGLRenderTarget | null = null;
  /** Context-only depth into `contextDepth` under the current viewport, then arms the fill's compare. */
  const drawContextDepth = (shown: THREE.Camera) => {
    const ratio = renderer.getPixelRatio();
    const buffer = renderer.getDrawingBufferSize(new THREE.Vector2());
    if (!contextDepth) {
      contextDepth = new THREE.WebGLRenderTarget(buffer.x, buffer.y, {
        depthTexture: new THREE.DepthTexture(buffer.x, buffer.y, THREE.UnsignedIntType),
      });
    } else if (contextDepth.width !== buffer.x || contextDepth.height !== buffer.y) {
      contextDepth.setSize(buffer.x, buffer.y);
    }
    // The pass must land where the fill will: the live viewport (thumbnails use a corner of it).
    contextDepth.viewport.copy(renderer.getViewport(new THREE.Vector4())).multiplyScalar(ratio);
    const target = renderer.getRenderTarget();
    veil.contextDepthSize.value.set(0, 0);
    // Unbound while it is drawn into: sampling the target being written is a GL feedback loop,
    // which drops the draw and leaves last frame's pane empty.
    veil.contextDepth.value = null;
    glass(true);
    renderer.setRenderTarget(contextDepth);
    renderer.clear();
    renderer.render(scene, shown);
    renderer.setRenderTarget(target);
    veil.contextDepth.value = contextDepth.depthTexture;
    veil.contextDepthSize.value.set(buffer.x, buffer.y);
  };
  /** Element ids, view normals and drawn opacity for the main picture, redrawn only when the
   * camera, the size or what holds a pixel changed: a hover or a selection never redraws them.
   * Context goes down first and everything else over it whatever its depth, the inspection rule
   * (the subject reads through its translucent surroundings); shells and stubs share the
   * subject's depth, so the nearest of those owns the pixel. */
  const refreshIds = (shown: THREE.Camera) => {
    shown.updateMatrixWorld();
    const buffer = renderer.getDrawingBufferSize(new THREE.Vector2());
    const key = `${idsRevision}|${buffer.x}x${buffer.y}|${shown.matrixWorld.elements.join()}|${shown.projectionMatrix.elements.join()}`;
    if (key === idsKey) return;
    idsKey = key;
    scene.updateMatrixWorld();
    ids.setSize(buffer.x, buffer.y);
    const mask = shown.layers.mask;
    const autoClear = renderer.autoClear;
    const faces = [material, ...Array.from(caps.values(), (cap) => cap.material)];
    for (const face of faces) {
      // Ids are data: written whole, never blended with what the pixel held.
      face.blending = THREE.NoBlending;
      face.depthWrite = true;
    }
    material.colorWrite = true;
    material.depthFunc = THREE.LessEqualDepth;
    veil.contextDepthSize.value.set(0, 0);
    idState.sceneIdPass.value = true;
    ids.begin();
    renderer.autoClear = false;
    const pass = (layer: number, scenePass: number) => {
      shown.layers.set(layer);
      veil.scenePass.value = scenePass;
      renderer.render(scene, shown);
    };
    if (hasContext && contextMode !== "off" && batch.translucent) {
      pass(CONTEXT_LAYER, 5);
      renderer.clearDepth();
    }
    if (hasShell) pass(SHELL_LAYER, 4);
    if (hasStub) pass(STUB_LAYER, 6);
    pass(ID_LAYER, 1);
    ids.end();
    renderer.autoClear = autoClear;
    idState.sceneIdPass.value = false;
    veil.scenePass.value = 1;
    shown.layers.mask = mask;
    for (const face of faces) face.blending = THREE.NormalBlending;
  };
  const drawScene = (shown: THREE.Camera, overlay?: () => void, lines = false) => {
    const mask = shown.layers.mask;
    const autoClear = renderer.autoClear;
    renderer.clear();
    renderer.autoClear = false;
    material.depthWrite = true;
    caps.forEach((cap) => {
      cap.material.depthWrite = true;
    });
    // Subjects first, then the stub depth pre-pass: each pixel records its nearest stub surface in
    // front of the subject, colour withheld. Pre-pass first erased any subject behind a stub, and
    // insulation wrapping the subject greyed the whole system (EX 7, 2026-10-27).
    veil.scenePass.value = 1;
    renderer.render(scene, shown);
    shown.layers.set(STUB_LAYER);
    veil.scenePass.value = 6;
    material.colorWrite = false;
    renderer.render(scene, shown);
    material.colorWrite = true;
    shown.layers.mask = mask;
    // Stub fill: only the pixel's nearest stub passes EQUAL, so overlapping translucent pieces
    // blend once.
    shown.layers.set(STUB_LAYER);
    veil.scenePass.value = 2;
    material.depthWrite = false;
    material.depthFunc = THREE.EqualDepth;
    renderer.render(scene, shown);
    material.depthFunc = THREE.LessEqualDepth;
    shown.layers.mask = mask;
    // 2026-10-27 glass, depth path: envelopes first, then context as the nearest-surface pane,
    // drawn after every subject, stub, line and hull. A context-only depth pre-pass (same camera,
    // same viewport) records the nearest context surface; the fill discards anything behind it, so
    // crossing sheets never stack whatever their draw order. The fill still depth-tests the main
    // buffer, so context behind a subject is hidden and context in front tints it. The main buffer
    // never takes context depth (walls would hide the system), so there is no sort. The sort-by-centre
    // attempt (2026-10-26) double-stacked crossing roof and chimney on Chadds.
    // EXCEPTION to the one-sorted-translucent-pass rule: context behind an equipment envelope
    // draws over it; equipment owns no depth and that ordering is unruled.
    glass(false);
    if (hasShell) {
      shown.layers.set(SHELL_LAYER);
      veil.scenePass.value = 4;
      renderer.render(scene, shown);
    }
    if (hasContext && contextMode === "glass" && batch.translucent) {
      shown.layers.set(CONTEXT_LAYER);
      veil.scenePass.value = 5;
      drawContextDepth(shown);
      glass(true);
      renderer.render(scene, shown);
      glass(false);
      veil.contextDepthSize.value.set(0, 0);
    }
    shown.layers.mask = mask;
    veil.scenePass.value = 1;
    glass(true);
    // Silhouettes and creases land on the finished faces, under the highlights.
    if (lines) edges.render(renderer, shown);
    overlay?.();
    renderer.autoClear = autoClear;
  };
  const stills: ((png: Blob | null) => void)[] = [];
  const drawThumbs = () => {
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
        place(axis, fitPlane(axis, subjectBounds ?? bounds, at), at);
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
    if (plane) place(plane.axis, plane.viewport, size);
    thumbsStale = false;
  };
  // OrbitControls fires per pointer move; coalesce those and every prop change into one frame.
  const render = () => {
    frame ||= requestAnimationFrame(() => {
      frame = 0;
      // A pane drag scales the retained picture; observers and animation resume at release.
      if (mount.closest("[data-pane-resizing]")) return render();
      if (sizePending) measure();
      const started = performance.now();
      let boundsSettled: boolean | null = null;
      if (returning) {
        const t = cameraReturnProgress(returning, started, look.camera.returnMs);
        limits = mixCameraBounds(returning.from, returning.to, 1 - (1 - t) ** 3);
        if (t === 1) returning = null;
        boundsSettled = t === 1;
      }
      enforceCamera();
      if (plane) {
        plane.viewport = boundPlane(plane.axis, plane.viewport, size, limits);
        place(plane.axis, plane.viewport, size);
      }
      if (boundsSettled !== null) moves.dispatchEvent({ type: "bounds", settled: boundsSettled });
      if (measuring) {
        renderer.info.autoReset = false;
        renderer.info.reset();
      }
      let animate = false;
      let appearanceChanged = false;
      const seconds = started / 1000;
      for (const held of layers.values()) {
        const { layer, group } = held;
        if (!layer.frame && !layer.damage) continue;
        const state = stateOf(layer);
        const selected = !!layer.targets?.some((t) => selectedIds.has(t.elementId));
        const lit = !!layer.targets?.some((t) => litIds.has(t.elementId));
        const before = held.appearance;
        // Camera motion changes projection, not issue appearance. Only changed states and finite
        // transitions run layer updates; semantic layer count must not multiply orbit work.
        if (
          before &&
          !before.animated &&
          before.revision === layerRevision &&
          before.state === state &&
          before.selected === selected &&
          before.lit === lit
        )
          continue;
        const at: LayerFrame = {
          look,
          contains: (point) => clipContains(clipVolume, point, origin.toArray()),
          shown: (key) => {
            const id = batchIdByKey.get(key);
            return id !== undefined && batch.getVisibleAt(id);
          },
          ink,
          seconds,
          reducedMotion: motion.matches,
          state,
          landed: state === "focus" ? seconds - focusedAt : Infinity,
          selected,
          lit,
        };
        const animated = layer.damage
          ? (damageBatch?.update(layer, at) ?? false)
          : layer.frame!(group, at);
        held.appearance = { revision: layerRevision, state, selected, lit, animated };
        appearanceChanged = true;
        animate ||= animated;
      }
      // Geometry is unchanged between the main, thumbnail, glow and outline passes.
      if (appearanceChanged && markBatch?.sync()) fitLines(markBatch.group);
      if (outlineDirty.size) syncOutlines();
      // Update transforms once, including any frame callback's changes, before all passes.
      scene.updateMatrixWorld();
      if (thumbsStale) drawThumbs();
      const shown = active();
      const lines = edges.on() && byId.length > 0;
      if (lines) refreshIds(shown);
      drawScene(
        shown,
        () => {
          if (glowing) glow.render(scene, shown, () => seedOccluders(shown));
          if (outlined.children.length)
            outline.render(scene, shown, outlined, () => seedOccluders(shown));
        },
        lines,
      );
      // The drawing buffer is this frame's only until the task ends: toBlob copies it now.
      for (const done of stills.splice(0)) canvas.toBlob(done, "image/png");
      if (measuring) fence(started);
      tell();
      if (animate || returning) render();
    });
  };
  const fence = (started: number) => {
    const info = renderer.info;
    const gl = renderer.getContext() as WebGL2RenderingContext;
    mark("submitted", {
      instances: byId.length,
      focus: byId.filter((i) => i.focus).length,
      cpuMs: performance.now() - started,
      calls: info.render.calls,
      triangles: info.render.triangles,
      geometries: info.memory.geometries,
      textures: info.memory.textures,
    });
    const membership = { instances: byId.length, focus: byId.filter((i) => i.focus).length };
    const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    gl.flush();
    const complete = () => {
      if (!sync || gl.isContextLost()) return;
      const status = gl.clientWaitSync(sync, 0, 0);
      if (status === gl.TIMEOUT_EXPIRED) return void requestAnimationFrame(complete);
      gl.deleteSync(sync);
      mark(status === gl.WAIT_FAILED ? "gpu-failed" : "gpu-complete", { status, ...membership });
    };
    requestAnimationFrame(complete);
  };
  const measure = () => {
    sizePending = false;
    if (mount.clientWidth === 0 || mount.clientHeight === 0) return;
    const next = { width: mount.clientWidth, height: mount.clientHeight };
    if (next.width === size.width && next.height === size.height) return;
    size = next;
    renderer.setSize(size.width, size.height, false);
    glow.setSize(size.width, size.height);
    outline.setSize(size.width, size.height);
    fitLines(scene);
    resizeCamera(camera, size.width / size.height);
    if (plane) place(plane.axis, plane.viewport, size);
    thumbsStale = true;
  };
  // Resize clears WebGL: measure and draw in the same frame, never in ResizeObserver delivery.
  const resize = () => {
    sizePending = true;
    render();
  };
  controls.addEventListener("change", render);
  // The plane picture pans with any drag and zooms about the pointer; it publishes like a gesture.
  let panning: { x: number; y: number; id: number } | null = null;
  const planeDown = (event: PointerEvent) => {
    if (!plane) return;
    panning = { x: event.clientX, y: event.clientY, id: event.pointerId };
    moves.dispatchEvent({ type: "start" });
  };
  const planeMove = (event: PointerEvent) => {
    if (!plane || !panning || event.pointerId !== panning.id) return;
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
    place(plane.axis, plane.viewport, size);
    render();
    moves.dispatchEvent({ type: "change" });
  };
  const planeUp = (event: PointerEvent) => {
    if (!panning || event.pointerId !== panning.id) return;
    panning = null;
    moves.dispatchEvent({ type: "end" });
  };
  const planeWheel = (event: WheelEvent) => {
    if (!plane) return;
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
    place(plane.axis, plane.viewport, size);
    render();
    moves.dispatchEvent({ type: "start" });
    moves.dispatchEvent({ type: "end" });
  };
  canvas.addEventListener("pointerdown", planeDown);
  window.addEventListener("pointermove", planeMove);
  window.addEventListener("pointerup", planeUp);
  const reading = createWheelReader();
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
    const perPx = viewHeight(camera, controls.target) / size.height;
    const move = right.multiplyScalar(x * perPx).add(up.multiplyScalar(-y * perPx));
    moves.dispatchEvent({ type: "start" });
    camera.position.add(move);
    controls.target.add(move);
    controls.update();
    moves.dispatchEvent({ type: "end" });
  };
  const releaseGestures = captureGestures(wheelHost, wheel);
  const observer = new ResizeObserver(resize);
  observer.observe(mount);
  resize();

  let layerRevision = 0;
  let damageBatch: ReturnType<typeof createDamageBatch> | null = null;
  let markBatch: ReturnType<typeof createMarkBatch> | null = null;
  const layers = new Map<
    string,
    {
      layer: Layer3D;
      group: THREE.Group;
      /** What the group draws, taken as it was built (`layer-signature.ts`). */
      signature: string;
      /** The latest other layer object proven to draw the same thing. */
      twin?: Layer3D;
      appearance?: {
        revision: number;
        state: IssueState;
        selected: boolean;
        lit: boolean;
        animated: boolean;
      };
    }
  >();
  scene.matrixWorldAutoUpdate = false;
  let litIssue: string | null = null;
  let focusedIssue: string | null = null;
  let reachedIssue: string | null = null;
  /** When the focused issue became the focus (seconds, `performance.now` clock). */
  let focusedAt = -Infinity;
  const stateOf = (layer: Layer3D): IssueState => {
    const has = (key: string | null) => key !== null && !!layer.targets?.some((t) => t.key === key);
    return has(focusedIssue)
      ? "focus"
      : has(litIssue)
        ? "hover"
        : has(reachedIssue)
          ? "reach"
          : "rest";
  };
  let glowing = false;
  const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
  const motionChanged = () => {
    layerRevision++;
    render();
  };
  motion.addEventListener("change", motionChanged);
  /** The one re-apply path: a theme change or a look change re-reads grounds and re-tints. */
  const applyLook = () => {
    layerRevision++;
    const next = sceneGrounds(mount, look);
    ground.copy(next.ground);
    ink.copy(next.ink);
    grounds = { ...next, ground, ink };
    applyStage();
    byId.forEach((_, id) => tint(id, marked.get(id) ?? null));
    thumbsStale = true;
    applyVisibility();
  };
  const theme = new MutationObserver(applyLook);
  theme.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["style"],
  });
  const issueRay = new THREE.Raycaster();
  const disposeTree = (root: THREE.Object3D) =>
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
  /** Pixel-width lines take the canvas size in CSS px. */
  function fitLines(root: THREE.Object3D) {
    root.traverse((object) => {
      if (object instanceof LineSegments2)
        (object.material as LineMaterial).resolution.set(size.width, size.height);
    });
  }
  /** Each layer's marks as world segments, for the reach test (lines exactly, volumes by box). */
  const reachOf = new Map<string, Float32Array>();
  /** World segments of a layer's marks: its pixel lines exactly, anything else by its box edges. */
  const segmentsOf = (group: THREE.Group) => {
    group.updateMatrixWorld(true);
    const out: number[] = [];
    const p = new THREE.Vector3();
    const box = new THREE.Box3();
    group.traverse((object) => {
      if (object instanceof LineSegments2) {
        if (object.userData.casing || object.userData.behind) return;
        const start = object.geometry.getAttribute("instanceStart");
        const end = object.geometry.getAttribute("instanceEnd");
        for (let i = 0; i < start.count; i++)
          for (const a of [start, end])
            out.push(...p.fromBufferAttribute(a, i).applyMatrix4(object.matrixWorld).toArray());
      } else if (object instanceof THREE.Mesh && object.layers.isEnabled(0)) {
        box.setFromObject(object);
        const { min, max } = box;
        const corner = (i: number) => [
          i & 1 ? max.x : min.x,
          i & 2 ? max.y : min.y,
          i & 4 ? max.z : min.z,
        ];
        for (const [i, j] of BOX_EDGES) out.push(...corner(i), ...corner(j));
      }
    });
    return new Float32Array(out);
  };
  /** Screen distance (CSS px) from a point to the nearest projected segment; Infinity off-screen. */
  const distanceTo = (segments: Float32Array, x: number, y: number, camera: THREE.Camera) => {
    const a = new THREE.Vector3();
    const b = new THREE.Vector3();
    let best = Infinity;
    for (let i = 0; i < segments.length; i += 6) {
      a.set(segments[i]!, segments[i + 1]!, segments[i + 2]!).project(camera);
      b.set(segments[i + 3]!, segments[i + 4]!, segments[i + 5]!).project(camera);
      if (a.z > 1 || b.z > 1) continue;
      const ax = ((a.x + 1) / 2) * size.width,
        ay = ((1 - a.y) / 2) * size.height;
      const dx = ((b.x + 1) / 2) * size.width - ax,
        dy = ((1 - b.y) / 2) * size.height - ay;
      const t = Math.max(
        0,
        Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy || 1)),
      );
      best = Math.min(best, Math.hypot(x - ax - t * dx, y - ay - t * dy));
    }
    return best;
  };

  const outlined = new THREE.Group();
  outlined.position.copy(origin);
  scene.add(outlined);
  /** Context bounds proxies, by scene index: drawn as box edges, never as faces. */
  let ghosts: number[] = [];
  const contextLines = new THREE.LineSegments(new THREE.BufferGeometry(), contextMaterial);
  contextLines.frustumCulled = false;
  contextLines.renderOrder = 2;
  scene.add(contextLines);
  const syncContextLines = () => (contextLines.visible = contextMode !== "off");
  let fieldRevision = 0;
  let ghostRevision = 0;
  let ghostStamp = "";
  /** The shown ghosts whose reach can show: a box is kept when its nearest possible point lies
   * inside the veil's far edge (one field read per box). The fragment fade does the rest. */
  const rebuildGhosts = () => {
    const reach = veil.veilFar.value;
    const stamp = `${ghostRevision}|${fieldRevision}|${reach}`;
    if (stamp === ghostStamp) return;
    ghostStamp = stamp;
    const kept = ghosts.filter((id) => {
      const box = byId[id]!.primitive;
      if (box?.kind !== "oriented-box" || !batch.getVisibleAt(id)) return false;
      return veilDistance(field, box.box.center) - Math.hypot(...box.box.halfSize) < reach;
    });
    const positions = new Float32Array(kept.length * GHOST_EDGES.length * 3);
    const corner = new THREE.Vector3();
    let at = 0;
    for (const id of kept) {
      // Bounds-centred like the batch, so a far-from-origin model keeps its hairlines steady.
      const matrix = primitiveMatrix(byId[id]!.primitive!, origin);
      for (const n of GHOST_EDGES) {
        corner.set(n & 1 ? 0.5 : -0.5, n & 2 ? 0.5 : -0.5, n & 4 ? 0.5 : -0.5).applyMatrix4(matrix);
        corner.toArray(positions, at);
        at += 3;
      }
    }
    contextLines.position.copy(origin);
    contextLines.geometry.dispose();
    contextLines.geometry = new THREE.BufferGeometry().setAttribute(
      "position",
      new THREE.BufferAttribute(positions, 3),
    );
  };
  const batchIdByKey = new Map(byId.map((instance, id) => [instance.key, id]));
  const marked = new Map<number, Mark>();
  /** Revit ids of the selected elements, for marks standing on them. */
  const selectedIds = new Set<number>();
  const litIds = new Set<number>();
  /** What the page asked to be painted. Held by reference: the sets are never mutated. */
  let selectedKeys = NO_KEYS;
  let litKeys = NO_KEYS;
  let hiddenKeys = NO_KEYS;
  let isolatedKeys: ReadonlySet<string> | null = null;
  let hoveredKey: string | null = null;
  let hoveredId: number | undefined;
  let marksChanged = false;
  /** Marks whose outline mesh no longer matches `marked`; rebuilt once, on the next frame. */
  const outlineDirty = new Set<Mark>();
  /** One element's mark from what is painted now. Its fill and outline follow in place; nothing
   * else is touched, so a hover costs the element left and the element entered. */
  const remark = (id: number) => {
    const { key } = byId[id]!;
    const mark = batch.getVisibleAt(id)
      ? attentionMark(selectedKeys.has(key), id === hoveredId, litKeys.has(key))
      : null;
    const before = marked.get(id) ?? null;
    if (mark === before) return;
    if (mark) marked.set(id, mark);
    else marked.delete(id);
    tint(id, mark);
    if (before) outlineDirty.add(before);
    if (mark) outlineDirty.add(mark);
    marksChanged = true;
  };
  /** After a batch of `remark`s: what marks standing on those elements read, then one frame. */
  const settleMarks = () => {
    if (!marksChanged) return;
    marksChanged = false;
    layerRevision++;
    selectedIds.clear();
    litIds.clear();
    for (const [id, mark] of marked) {
      const revitId = byId[id]!.revitId;
      if (revitId == null) continue;
      litIds.add(revitId);
      if (mark === "selected") selectedIds.add(revitId);
    }
    render();
  };
  /** The silhouette mask meshes of the marks that changed; the others keep theirs. */
  const syncOutlines = () => {
    for (const mark of outlineDirty) {
      for (const child of outlined.children.filter((child) => child.userData.mark === mark)) {
        outlined.remove(child);
        disposeTree(child);
      }
      const marks = [...marked].filter(([, m]) => m === mark).slice(0, OUTLINED);
      // One mesh per tier: context outlines veil (`veilOutline`), subject outlines do not.
      for (const context of [false, true]) {
        const sources = marks
          .filter(([id]) => (paints[id]!.tier === "context") === context)
          .map(([id]) => instancePositions(meshes, byId[id]!));
        if (!sources.length) continue;
        const positions = new Float32Array(sources.reduce((n, p) => n + p.length, 0));
        let at = 0;
        for (const source of sources) {
          for (let i = 0; i < source.length; i++)
            positions[at++] = source[i]! - origin.getComponent(i % 3);
        }
        const mesh = new THREE.Mesh(
          new THREE.BufferGeometry().setAttribute(
            "position",
            new THREE.BufferAttribute(positions, 3),
          ),
          // Blending and depth test are set per mask pass (`outline.ts`); the offset lets the
          // element pass against its own seeded depth.
          new THREE.MeshBasicMaterial({
            color: OUTLINE_CHANNEL[mark],
            depthWrite: false,
            side: THREE.DoubleSide,
            polygonOffset: true,
            polygonOffsetFactor: -1,
            polygonOffsetUnits: -4,
          }),
        );
        applyClip(mesh.material);
        veilOutline(mesh.material, veil, context);
        mesh.layers.set(OUTLINE_LAYER);
        mesh.frustumCulled = false;
        mesh.userData.mark = mark;
        outlined.add(mesh);
      }
    }
    outlineDirty.clear();
  };
  /** What is shown at all: the hidden and isolated sets and the look's context filters. The one
   * pass over every element, run when those change, never for a selection or a hover. */
  const applyVisibility = () => {
    hasContext = false;
    hasShell = false;
    hasStub = false;
    byId.forEach(({ key, categoryId }, id) => {
      const { tier, neighbour } = paints[id]!;
      const ghost = isGhost(paints[id]!, byId[id]!);
      const shown =
        !hiddenKeys.has(key) &&
        (!isolatedKeys || isolatedKeys.has(key)) &&
        contextVisible(categoryId, tier, look.layers, neighbour);
      if (batch.getVisibleAt(id) !== shown) {
        batch.setVisibleAt(id, shown);
        if (ghost) ghostRevision++;
        else idsRevision++;
      }
      hasContext ||= shown && tier === "context" && !ghost;
      hasShell ||= shown && tier === "envelope";
      hasStub ||= shown && tier === "stub";
      const cap = caps.get(id);
      if (cap) cap.visible = shown && !clipVolume?.preview;
      remark(id);
    });
    rebuildGhosts();
    marksChanged = true;
    settleMarks();
  };

  const rebuildCaps = () => {
    const stamp = JSON.stringify([clipVolume?.section, look.section.cap]);
    idsRevision++;
    if (clipVolume?.preview) {
      caps.forEach((cap) => {
        cap.visible = false;
      });
      return;
    }
    if (stamp === capStamp) {
      caps.forEach((cap, id) => {
        cap.visible = batch.getVisibleAt(id);
      });
      return;
    }
    capStamp = stamp;
    caps.forEach((cap) => {
      scene.remove(cap);
      cap.geometry.dispose();
      cap.material.dispose();
    });
    caps.clear();
    if (!clipVolume?.section || look.section.cap === "open") return;
    // Context boxes are bounds proxies, so their clipped faces stay open rather than claim a solid section.
    for (const cut of sectionCaps(
      meshes,
      clipVolume.section,
      (i) => !i.primitive || paintOf(i, paintBy).tier !== "context",
    )) {
      const id = byId.indexOf(cut.instance);
      if (id < 0) continue;
      const positions = rebaseCaps(cut.positions, clipVolume.section, origin.toArray());
      const geometry = new THREE.BufferGeometry().setAttribute(
        "position",
        new THREE.BufferAttribute(positions, 3),
      );
      geometry.setAttribute(
        "continuationDistance",
        new THREE.BufferAttribute(new Float32Array(positions.length / 3).fill(1e6), 1),
      );
      geometry.computeVertexNormals();
      const capMaterial = new THREE.MeshLambertMaterial({
        ...GROUND_MATERIAL,
        side: THREE.DoubleSide,
        polygonOffset: true,
        polygonOffsetFactor: -1,
        polygonOffsetUnits: -1,
      });
      applyClip(capMaterial);
      veilMaterial(capMaterial, veil, "tier");
      // A cut face is its element's: it names the same instance its batch faces do.
      writeElementIds(capMaterial, idState, batch.localOf(id));
      const cap = new THREE.Mesh(geometry, capMaterial);
      cap.position.copy(origin);
      cap.visible = batch.getVisibleAt(id);
      if (paints[id]!.tier === "context") cap.layers.set(CONTEXT_LAYER);
      else if (paints[id]!.tier === "envelope") cap.layers.set(SHELL_LAYER);
      else cap.layers.enable(ID_LAYER);
      scene.add(cap);
      caps.set(id, cap);
      tint(id, marked.get(id) ?? null);
    }
  };
  const capRay = new THREE.Raycaster();
  capRay.layers.enableAll();
  /** The element an id pixel names. Context is a surface the pointer can meet only as the glass
   * pane: in lines mode its pixels carry lines, never a pick. */
  const elementOf = (code: ElementCode | null): SceneInstance | null => {
    if (!code || (code.context && contextMode !== "glass")) return null;
    const id = batch.elementAt(code.translucent, code.instance);
    return id === undefined ? null : (byId[id] ?? null);
  };
  /** A layer's drawing, built once, with what it draws taken before any material is extended. */
  const drawLayer = (layer: Layer3D) => {
    const group = new THREE.Group();
    group.name = layer.key;
    layer.build(group);
    return { group, signature: layerSignature(layer, group) };
  };
  const api = {
    meshes: () => meshes,
    clear() {
      api.setLayers([]);
      batch.disposeExcept();
      batch = new FaceBatches(undefined, undefined, []);
      for (const child of outlined.children.slice()) {
        outlined.remove(child);
        disposeTree(child);
      }
      marked.clear();
      outlineDirty.clear();
      hoveredId = undefined;
      ghosts = [];
      ghostRevision++;
      idsRevision++;
      caps.forEach((cap) => {
        scene.remove(cap);
        disposeTree(cap);
      });
      caps.clear();
      capStamp = "";
      byId.length = 0;
      paints.length = 0;
      batchIdByKey.clear();
      meshes = new SceneMeshes(new Float32Array(), bounds, []);
      paintBy = undefined;
      field = { data: new Uint8Array([255]), dims: [1, 1, 1], min: [0, 0, 0], cellFt: 1 };
      fieldRevision++;
      setVeilField(veil, field);
      rebuildGhosts();
    },
    frameBounds: () => bounds,
    /** Camera zoom belongs to the caller's picture, independently of edit geometry bounds. */
    setFrameBounds(next: typeof bounds) {
      if (bounds === next) return;
      bounds = next;
      applyStage();
      render();
    },
    async stage(
      plan: ScenePlan,
      ready: PreparedGeometry,
      signal: AbortSignal,
      preserveLayers = false,
    ) {
      const next = plan.meshes;
      const check = () => signal.throwIfAborted();
      check();
      const nextPaints = plan.roles;
      const incoming = await prepareFaceBatches(
        next,
        ready,
        nextPaints,
        material,
        preserveLayers ? batch : undefined,
        check,
      );
      try {
        await uploadFaceBatches(renderer, incoming, batch, active(), check);
        check();
      } catch (error) {
        incoming.disposeExcept(batch);
        throw error;
      }
      const reusedDepth = !!incoming.depth && incoming.depth.mesh === batch.depth?.mesh;
      mark("uploaded", { instances: next.instances.length, reusedDepth });
      let owned = true;
      return {
        release() {
          if (!owned) return;
          owned = false;
          incoming.disposeExcept(batch);
        },
        commit(appearance: PaintOf | undefined) {
          check();
          if (!owned) throw Error("Scene stage already released");
          owned = false;
          const nextPaint = planPaint(plan, appearance);
          const nextPaints = next.instances.map((i) => paintOf(i, nextPaint));
          // Atomic ownership transfer: no frame or picker sees half-installed membership.
          // Optional context keeps the same focus and already-current world-space diagnostics.
          // Clearing them here repeats their geometry build and stalls the held pointer.
          if (!preserveLayers) api.setLayers([]);
          caps.forEach((cap) => {
            scene.remove(cap);
            disposeTree(cap);
          });
          caps.clear();
          capStamp = "";
          for (const child of outlined.children.slice()) {
            outlined.remove(child);
            disposeTree(child);
          }
          batch.disposeExcept(incoming);
          batch = incoming;
          meshes = next;
          origin.fromArray(center(next.bounds));
          outlined.position.copy(origin);
          // Each part enters only the passes that keep its fragments: every pass submits and
          // sorts a whole batch, and the discarded half used to cost as much as the drawn one.
          batch.depth?.mesh.layers.enable(OCCLUDER_LAYER);
          batch.depth?.mesh.layers.enable(STUB_LAYER);
          batch.depth?.mesh.layers.enable(ID_LAYER);
          batch.translucent?.mesh.layers.set(CONTEXT_LAYER);
          batch.translucent?.mesh.layers.enable(SHELL_LAYER);
          batch.addTo(scene);
          byId.splice(0, byId.length, ...next.instances);
          paintBy = nextPaint;
          paints.splice(0, paints.length, ...nextPaints);
          batchIdByKey.clear();
          byId.forEach((i, id) => batchIdByKey.set(i.key, id));
          ghosts = byId.flatMap((i, id) => (isGhost(paints[id]!, i) ? [id] : []));
          ghostRevision++;
          idsRevision++;
          hoveredId = hoveredKey === null ? undefined : batchIdByKey.get(hoveredKey);
          LOOK.offer(
            "layers",
            "hiddenCategories",
            [
              ...new Set(
                byId
                  .filter((_, id) => paints[id]!.tier === "context" || paints[id]!.tier === "stub")
                  .flatMap((i) => (i.categoryId === null ? [] : [String(i.categoryId)])),
              ),
            ].sort(),
            Object.fromEntries(
              byId
                .filter((i) => i.categoryId !== null)
                .map((i) => [String(i.categoryId), i.category]),
            ),
          );
          field = ready.field;
          fieldRevision++;
          setVeilField(veil, field);
          // Scene indices changed owners: every mark is re-derived, every outline rebuilt.
          marked.clear();
          for (const mark of ["selected", "lit", "hover"] as const) outlineDirty.add(mark);
          byId.forEach((_, id) => tint(id));
          subjectBounds =
            boundsOfInstances(meshes, (i) => paintOf(i, paintBy).tier !== "context") ??
            (preserveLayers ? subjectBounds : null);
          limits = subjectBounds
            ? cameraBounds(subjectBounds, look.camera.zoomOutFactor, look.camera.panMargin)
            : null;
          returning = null;
          applyStage();
          applyVisibility();
          rebuildCaps();
          thumbsStale = true;
          moves.dispatchEvent({ type: "change" });
          mark("membership", { instances: byId.length, focus: byId.filter((i) => i.focus).length });
          render();
        },
      };
    },
    canvas,
    /** The next drawn frame as a PNG: the WebGL picture only, without DOM drawn over it. */
    still: () =>
      new Promise<Blob>((resolve, reject) => {
        stills.push((png) => (png ? resolve(png) : reject(Error("Picture export failed"))));
        render();
      }),
    gestureSize: () => [size.height, viewHeight(camera, controls.target)] as const,
    controls,
    moves,
    /** The camera the picture shows now: the orbit's, or the plane's. */
    active,
    /** The element the picture shows under the pointer, read now: one pixel of the id buffer.
     * For a press that must answer in its own event (a click, a context menu). */
    pickElement(at: { clientX: number; clientY: number }): SceneInstance | null {
      if (!byId.length) return null;
      refreshIds(active());
      const pixel = pixelAt(canvas, at, ids.width(), ids.height());
      return pixel ? elementOf(ids.read(pixel.x, pixel.y)) : null;
    },
    /** The same element without waiting on the GPU, for the moving pointer. It resolves a frame
     * or two later; an answer for a scene that was replaced meanwhile is null. */
    async pickElementSoon(at: { clientX: number; clientY: number }) {
      if (!byId.length) return null;
      refreshIds(active());
      const pixel = pixelAt(canvas, at, ids.width(), ids.height());
      if (!pixel) return null;
      const asked = batch;
      const code = await ids.readSoon(pixel.x, pixel.y);
      return asked === batch ? elementOf(code) : null;
    },
    /** A click's hit: the element from the id buffer, then the world point where the pointer's
     * ray first meets that one element's surviving surface (its own triangles or its cut face). */
    pick(at: { clientX: number; clientY: number }): Pick | null {
      const instance = api.pickElement(at);
      const ray = instance && rayAt(canvas, at, active());
      if (!instance || !ray) return null;
      const id = batchIdByKey.get(instance.key)!;
      const kept = (point: THREE.Vector3) =>
        clipContains(clipVolume, point.toArray(), origin.toArray());
      let point = batch.pointOn(id, ray, kept);
      const cap = caps.get(id);
      if (cap?.visible) {
        capRay.ray.copy(ray);
        const cut = capRay.intersectObject(cap, false).find((hit) => kept(hit.point))?.point;
        if (
          cut &&
          (!point ||
            cut.distanceToSquared(ray.origin) <
              new THREE.Vector3(...point).distanceToSquared(ray.origin))
        )
          point = cut.toArray();
      }
      // The pixel is the element's, so a ray that grazes past every triangle still names it:
      // answer with the ray's closest approach to the element.
      const box = point ? null : boundsOfInstances(meshes, (i) => i === instance);
      return {
        instance,
        point:
          point ??
          ray
            .closestPointToPoint(new THREE.Vector3(...center(box ?? bounds)), new THREE.Vector3())
            .toArray(),
      };
    },
    pickIssue(at: { clientX: number; clientY: number }): IssueTarget | null {
      const rect = canvas.getBoundingClientRect();
      if (!rect.width || !rect.height) return null;
      issueRay.setFromCamera(
        new THREE.Vector2(
          ((at.clientX - rect.left) / rect.width) * 2 - 1,
          1 - ((at.clientY - rect.top) / rect.height) * 2,
        ),
        active(),
      );
      // A seven-pixel hit allowance keeps short join bars usable at a system-wide fit.
      issueRay.params.Line!.threshold = plane
        ? ((ortho.top - ortho.bottom) / rect.height) * 7
        : (viewHeight(camera, controls.target) / rect.height) * 7;
      // Pixel lines: their own width plus this many px across.
      issueRay.params.Line2 = { threshold: 12 };
      let nearest = Infinity;
      let picked: IssueTarget | null = null;
      for (const { layer, group } of layers.values()) {
        if (!layer.targets?.length) continue;
        group.updateMatrixWorld(true);
        const hit = issueRay
          .intersectObject(group, true)
          .find((hit) => clipContains(clipVolume, hit.point.toArray(), origin.toArray()));
        if (!hit || hit.distance >= nearest) continue;
        nearest = hit.distance;
        picked =
          layer.targets.find((t) => t.key === litIssue || t.key === focusedIssue) ??
          layer.targets[0]!;
      }
      return picked;
    },
    lightIssue(hovered: string | null, focused: string | null) {
      if (focused !== focusedIssue && focused !== null) focusedAt = performance.now() / 1000;
      litIssue = hovered;
      focusedIssue = focused;
      render();
    },
    /** The pointer approaching marks: the nearest issue within `REACH_PX` takes the reach rung. */
    reach(at: { clientX: number; clientY: number } | null) {
      let next: string | null = null;
      if (at) {
        const rect = canvas.getBoundingClientRect();
        const x = at.clientX - rect.left,
          y = at.clientY - rect.top;
        let nearest = REACH_PX;
        for (const { layer } of layers.values()) {
          const segments = reachOf.get(layer.key);
          if (!segments || !layer.targets?.length) continue;
          const d = distanceTo(segments, x, y, active());
          if (d > nearest) continue;
          nearest = d;
          next = layer.targets[0]!.key;
        }
      }
      if (next === reachedIssue) return;
      reachedIssue = next;
      render();
    },
    render,
    viewport: (): OrbitViewport => fromControls(controls, bounds),
    setOrbitPivot(pivot: readonly number[] | null) {
      orbitPivot = pivot;
    },
    setViewport(v: OrbitViewport) {
      placeViewport(limitViewport(v));
      if (plane) thumbsStale = true;
      render();
    },
    limitViewport,
    /** Preserve an existing picture across mesh replacement, then ease into the new subject. */
    recoverViewport(
      v: OrbitViewport,
      priorPlane: { axis: PlaneAxis; viewport: PlaneViewport } | null = null,
    ) {
      plane = priorPlane;
      controls.enabled = !plane;
      returnInside(v);
      placeViewport(limitViewport(v));
      render();
    },
    /** The plane picture's pose, or null while the orbit is shown. */
    plane: (): PlaneViewport | null => plane?.viewport ?? null,
    /** Show an axis orthographically (orbit controls off), or null for the orbit. */
    setPlane(next: { axis: PlaneAxis; viewport: PlaneViewport } | null) {
      if (next?.axis !== plane?.axis) thumbsStale = true;
      plane = next
        ? { ...next, viewport: boundPlane(next.axis, next.viewport, size, limits) }
        : null;
      controls.enabled = !plane;
      if (plane) place(plane.axis, plane.viewport, size);
      render();
    },
    setThumbs(next: Partial<Record<PlaneAxis, HTMLCanvasElement | null>>) {
      const axes = new Set([...Object.keys(thumbs), ...Object.keys(next)]) as Set<PlaneAxis>;
      if ([...axes].every((axis) => (thumbs[axis] ?? null) === (next[axis] ?? null))) return;
      thumbs = next;
      thumbsStale = true;
      render();
    },
    setOnFrame(next: typeof onFrame) {
      onFrame = next;
      framed = "";
      render();
    },
    reportFrame() {
      framed = "";
      tell();
    },
    /** What is selected, hidden, isolated and lit, by element key. Compared by content: an equal
     * set under a new object does nothing, and a changed one re-marks only the keys that moved. */
    paint(
      selected: ReadonlySet<string> = NO_KEYS,
      hidden: ReadonlySet<string> = NO_KEYS,
      isolated: ReadonlySet<string> | null = null,
      lit: ReadonlySet<string> = NO_KEYS,
    ) {
      const reshown = !sameKeys(hidden, hiddenKeys) || !sameKeys(isolated, isolatedKeys);
      const moved = [...changedKeys(selectedKeys, selected), ...changedKeys(litKeys, lit)];
      selectedKeys = selected;
      litKeys = lit;
      hiddenKeys = hidden;
      isolatedKeys = isolated;
      if (reshown) {
        // The thumbnails are each axis's overview: they redraw when what is shown changes, never
        // for a selection or a hover (three scene renders and a GPU readback, ~200 ms).
        thumbsStale = true;
        return applyVisibility();
      }
      for (const key of moved) {
        const id = batchIdByKey.get(key);
        if (id !== undefined) remark(id);
      }
      settleMarks();
    },
    /** The element under the pointer: a lighter fill and a thin outline. Null when none. Only
     * the element left and the element entered change. */
    hoverElement(key: string | null) {
      if (key === hoveredKey) return;
      hoveredKey = key;
      const before = hoveredId;
      hoveredId = key === null ? undefined : batchIdByKey.get(key);
      if (before !== undefined) remark(before);
      if (hoveredId !== undefined) remark(hoveredId);
      settleMarks();
    },
    /** Re-apply a changed look (the dev knobs) without rebuilding the scene. */
    setLook(next: Look) {
      if (next === look) return;
      const changedBounds =
        next.camera.zoomOutFactor !== look.camera.zoomOutFactor ||
        next.camera.panMargin !== look.camera.panMargin;
      look = next;
      applyLook();
      rebuildCaps();
      if (changedBounds) returnInside();
    },
    /** Purely visual: no capture or distance-field bake when a context layer changes. */
    setContextMode(mode: ContextMode = "glass", radiusFt?: number) {
      if (mode === contextMode && radiusFt === contextRadiusFt) return;
      contextRadiusFt = radiusFt;
      contextMode = mode;
      setVeilLook(veil, look.veil, contextRadiusFt);
      syncContextLines();
      rebuildGhosts();
      idsRevision++;
      thumbsStale = true;
      render();
    },
    /** Hue table and Colour dial: retint only, no capture or bake. */
    setHues(next: Kinds, mode: ColourMode) {
      // The table is plain data: an equal one under a new object retints nothing.
      const stamp = JSON.stringify([next, mode]);
      if (stamp === huesStamp) return;
      huesStamp = stamp;
      kinds = next;
      colourMode = mode;
      byId.forEach((_, id) => tint(id, marked.get(id) ?? null));
      thumbsStale = true;
      render();
    },
    /** Presentation cannot change the accepted structural plan or start a worker. */
    setAppearance(plan: ScenePlan, next: PaintOf | undefined) {
      paintBy = planPaint(plan, next);
      // The plan pins every tier, so a new callback can only move inks. Compare what it answers,
      // never its identity: an equal answer retints nothing and redraws no thumbnail.
      const changed = byId.flatMap((instance, id) => {
        const paint = paintOf(instance, paintBy);
        const same = samePaint(paint, paints[id]!);
        paints[id] = paint;
        return same ? [] : [id];
      });
      if (!changed.length) return;
      for (const id of changed) tint(id, marked.get(id) ?? null);
      thumbsStale = true;
      render();
    },
    setClip(volume: ClipVolume | null | undefined, sourceBounds = meshes.bounds) {
      // The same cut under a new object clips, caps and redraws nothing.
      const stamp = JSON.stringify([
        volume && [
          Array.from(volume.data),
          volume.counts,
          volume.keepInside,
          volume.section,
          volume.preview,
        ],
        center(sourceBounds),
        origin.toArray(),
      ]);
      if (stamp === clipStamp) return;
      clipStamp = stamp;
      volume = rebaseClip(volume, center(sourceBounds), origin.toArray());
      layerRevision++;
      clipVolume = volume;
      uniforms.clipPolygon.value = volume?.data.length
        ? volume.data
        : new Float32Array(3 * CLIP_POINTS * 2);
      uniforms.clipCount.value = volume?.counts ?? [0, 0, 0];
      uniforms.clipKeep.value = (volume?.keepInside ?? [true, true, true]).map(Number);
      const planes = sectionPlanes(volume?.section ?? null);
      uniforms.sectionCount.value = planes.length;
      const packed = new Float32Array(24);
      planes.forEach((p, i) =>
        packed.set(
          [p[0]!, p[1]!, p[2]!, p[3]! + p[0]! * origin.x + p[1]! * origin.y + p[2]! * origin.z],
          i * 4,
        ),
      );
      uniforms.sectionPlane.value = packed;
      rebuildCaps();
      thumbsStale = true;
      render();
    },
    /** One group per key, kept while its layer draws the same thing (`layer-signature.ts`),
     * rebuilt when the drawing changes, disposed when its key leaves. A page that hands over new
     * layer objects for an unchanged picture rebuilds no group, batch or thumbnail. */
    setLayers(next: readonly Layer3D[] = []) {
      const fresh = new Map<string, ReturnType<typeof drawLayer>>();
      const kept = next.map((layer) => {
        const held = layers.get(layer.key);
        if (!held) return false;
        if (held.layer === layer || held.twin === layer) return true;
        const drawn = drawLayer(layer);
        if (
          drawn.signature === held.signature &&
          held.layer.damage?.meshes === layer.damage?.meshes
        ) {
          disposeTree(drawn.group);
          held.twin = layer;
          return true;
        }
        fresh.set(layer.key, drawn);
        return false;
      });
      if (layers.size === next.length && kept.every(Boolean)) return;
      if (damageBatch) {
        scene.remove(damageBatch.group);
        damageBatch.dispose();
      }
      if (markBatch) {
        scene.remove(markBatch.group);
        markBatch.dispose();
      }
      for (const [key, held] of layers) {
        if (next.some((layer, index) => layer.key === key && kept[index])) continue;
        scene.remove(held.group);
        disposeTree(held.group);
        layers.delete(key);
        reachOf.delete(key);
      }
      for (const layer of next) {
        if (layers.has(layer.key)) continue;
        const { group, signature } = fresh.get(layer.key) ?? drawLayer(layer);
        group.traverse((object) => {
          if (object instanceof THREE.Mesh || object instanceof THREE.Line)
            for (const m of [object.material].flat() as THREE.Material[]) {
              applyClip(m);
              veilMaterial(m, veil);
            }
        });
        scene.add(group);
        layers.set(layer.key, { layer, group, signature });
        if (layer.targets?.length) reachOf.set(layer.key, segmentsOf(group));
      }
      // Each kept layer answers by the object its group and appearance were built from.
      const held = Array.from(layers.values(), ({ layer }) => layer);
      damageBatch = held.some((layer) => layer.damage) ? createDamageBatch(held, occluded) : null;
      if (damageBatch) {
        damageBatch.group.traverse((object) => {
          if (object instanceof THREE.Mesh) {
            applyClip(object.material);
            veilMaterial(object.material, veil);
          }
        });
        scene.add(damageBatch.group);
      }
      layerRevision++;
      markBatch = createMarkBatch(
        [...layers.values()].map(({ group }) => group),
        (material) => {
          applyClip(material);
          veilMaterial(material, veil);
        },
      );
      markBatch.sync();
      scene.add(markBatch.group);
      glowing = !!damageBatch;
      for (const { group } of layers.values())
        group.traverse((object) => void (glowing ||= object.layers.isEnabled(GLOW_LAYER)));
      fitLines(scene);
      thumbsStale = true;
      render();
    },
    dispose() {
      mark("dispose");
      api.clear();
      onFrame = null;
      cancelAnimationFrame(frame);
      motion.removeEventListener("change", motionChanged);
      theme.disconnect();
      observer.disconnect();
      controls.removeEventListener("change", render);
      controls.removeEventListener("end", turnEnd);
      controls.dispose();
      canvas.removeEventListener("pointerdown", planeDown);
      window.removeEventListener("pointermove", planeMove);
      window.removeEventListener("pointerup", planeUp);
      canvas.removeEventListener("pointerdown", turnStart, true);
      releaseGestures();
      if (markBatch) {
        scene.remove(markBatch.group);
        markBatch.dispose();
      }
      if (damageBatch) {
        scene.remove(damageBatch.group);
        damageBatch.dispose();
      }
      batch.disposeExcept();
      material.dispose();
      veil.veilField.value.dispose();
      contextDepth?.dispose();
      ids.dispose();
      edges.dispose();
      disposeTree(scene);
      scene.clear();
      glow.dispose();
      outline.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
      canvas.remove();
    },
  };
  return api;
}

export type SceneRenderer = ReturnType<typeof createRenderer>;
