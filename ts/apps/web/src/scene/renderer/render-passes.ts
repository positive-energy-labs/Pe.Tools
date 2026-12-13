import { setDamageHue } from "@pe/web-kernel/scene/damage";
import { CONTEXT_CREASE_DEG, type Look, type sceneGrounds } from "@pe/web-kernel/scene/grounds";
import type { ContextMode } from "@pe/web-kernel/scene/types";
import * as THREE from "three";
import type { attentionColours } from "../attention";
import type { createEdgePass } from "../edge-pass";
import type { FaceBatches } from "../face-batches";
import { OCCLUDER_LAYER, type createGlow } from "../glow";
import { ID_LAYER, type IdBuffer, type IdUniforms } from "../id-pass";
import type { createOutline } from "../outline";
import { setVeilLook, type VeilUniforms } from "../veil";
import type { CapMeshes } from "./cap-meshes";
import type { GhostLines } from "./ghost-lines";
import { CameraStamp, CONTEXT_LAYER, SHELL_LAYER, STUB_LAYER } from "./utils";

/** Applies look + theme grounds across lights, veil, ghosts, outline, glow, and screen-space edges. */
export function applyStageLook(args: {
  renderer: THREE.WebGLRenderer;
  grounds: ReturnType<typeof sceneGrounds>;
  look: Look;
  attention: ReturnType<typeof attentionColours>;
  hemisphere: THREE.HemisphereLight;
  sun: THREE.DirectionalLight;
  veil: VeilUniforms;
  contextRadiusFt: number | undefined;
  ghosts: GhostLines;
  outline: ReturnType<typeof createOutline>;
  occluded: { value: number };
  glow: ReturnType<typeof createGlow>;
  edges: ReturnType<typeof createEdgePass>;
}) {
  const {
    renderer,
    grounds,
    look,
    attention,
    hemisphere,
    sun,
    veil,
    contextRadiusFt,
    ghosts,
    outline,
    occluded,
    glow,
    edges,
  } = args;
  setDamageHue(grounds.damage);
  renderer.setClearColor(grounds.ground);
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
  ghosts.setLook(grounds.ink, look.veil.lineAlpha);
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
      ink: grounds.ink,
    },
  });
}

export function createRenderPasses(opts: {
  renderer: THREE.WebGLRenderer;
  scene: THREE.Scene;
  material: THREE.MeshLambertMaterial;
  veil: VeilUniforms;
  idState: IdUniforms;
  ids: IdBuffer;
  edges: ReturnType<typeof createEdgePass>;
  caps: CapMeshes;
  getState: () => {
    batch: FaceBatches;
    contextMode: ContextMode;
    hasContext: boolean;
    hasShell: boolean;
    hasStub: boolean;
  };
}) {
  const { renderer, scene, material, veil, idState, ids, edges, caps, getState } = opts;

  /** Bumped by whatever changes which element holds a pixel, apart from the camera and size. */
  let idsRevision = 0;
  const idStamp = new CameraStamp();
  /** Glass only: the allocated target, sized to the drawing buffer; null until first glass frame. */
  let contextDepth: THREE.WebGLRenderTarget | null = null;
  const drawBuffer = new THREE.Vector2();
  const viewportScratch = new THREE.Vector4();

  const glass = (depthWrite: boolean) => {
    material.depthWrite = depthWrite;
    caps.setDepthWrite(depthWrite);
  };

  /** Context-only depth into `contextDepth` under the current viewport, then arms the fill's compare. */
  const drawContextDepth = (shown: THREE.Camera) => {
    const ratio = renderer.getPixelRatio();
    renderer.getDrawingBufferSize(drawBuffer);
    if (!contextDepth) {
      contextDepth = new THREE.WebGLRenderTarget(drawBuffer.x, drawBuffer.y, {
        depthTexture: new THREE.DepthTexture(drawBuffer.x, drawBuffer.y, THREE.UnsignedIntType),
      });
    } else if (contextDepth.width !== drawBuffer.x || contextDepth.height !== drawBuffer.y) {
      contextDepth.setSize(drawBuffer.x, drawBuffer.y);
    }
    // The pass must land where the fill will: the live viewport (thumbnails use a corner of it).
    contextDepth.viewport.copy(renderer.getViewport(viewportScratch)).multiplyScalar(ratio);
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
    veil.contextDepthSize.value.set(drawBuffer.x, drawBuffer.y);
  };

  return {
    invalidateIds() {
      idsRevision++;
    },
    /** Depth of real subject geometry, no colour, into the bound target: the one occluder set every
     * highlight tests against. The batch material keeps section cuts and per-element visibility;
     * context and envelopes discard in this pass, so translucent context never occludes a mark. */
    seedOccluders(shown: THREE.Camera) {
      const layers = shown.layers.mask;
      material.colorWrite = false;
      material.depthWrite = true;
      // Translucent stubs never occlude a mark, like context: a wrapped subject's hover must show.
      shown.layers.set(OCCLUDER_LAYER);
      veil.scenePass.value = 1;
      renderer.render(scene, shown);
      material.colorWrite = true;
      shown.layers.mask = layers;
    },
    /** Element ids, view normals and drawn opacity for the main picture, redrawn only when the
     * camera, the size or what holds a pixel changed: a hover or a selection never redraws them.
     * Context goes down first and everything else over it whatever its depth, the inspection rule
     * (the subject reads through its translucent surroundings); shells and stubs share the
     * subject's depth, so the nearest of those owns the pixel. */
    refreshIds: (shown: THREE.Camera) => {
      shown.updateMatrixWorld();
      renderer.getDrawingBufferSize(drawBuffer);
      if (!idStamp.changed(shown, drawBuffer.x, drawBuffer.y, idsRevision)) return;
      scene.updateMatrixWorld();
      ids.setSize(drawBuffer.x, drawBuffer.y);
      const { batch, contextMode, hasContext, hasShell, hasStub } = getState();
      const mask = shown.layers.mask;
      const autoClear = renderer.autoClear;
      const faces = [material, ...caps.materials()];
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
    },
    drawScene(shown: THREE.Camera, overlay?: () => void, lines = false) {
      const { batch, contextMode, hasContext, hasShell } = getState();
      const mask = shown.layers.mask;
      const autoClear = renderer.autoClear;
      renderer.clear();
      renderer.autoClear = false;
      glass(true);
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
      // buffer, so context behind a subject is hidden and context in front tints it.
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
    },
    dispose() {
      contextDepth?.dispose();
      ids.dispose();
      edges.dispose();
    },
  };
}
