/** Scene3D's imperative renderer composition root. Batch vertices are bounds-centred to preserve
 * float32 fidelity; camera poses, layers and picks stay in world feet. Focused sibling modules
 * under `./renderer/` own the camera rig, clip shaders, render passes, frame loop, thumbnails,
 * membership, ghosts, section caps, element marks, layer runtime, and issue picking. */
import { GROUND_MATERIAL, LOOK, sceneGrounds, type Look } from "@pe/web-kernel/scene/grounds";
import { center } from "@pe/web-kernel/scene/orbit";
import type { ClipVolume, ContextMode, SceneMeshes } from "@pe/web-kernel/scene/types";
import * as THREE from "three";
import { attentionColours } from "./attention";
import { createEdgePass } from "./edge-pass";
import { createGlow } from "./glow";
import { createIdBuffer, idUniforms, writeElementIds } from "./id-pass";
import { createOutline } from "./outline";
import { createCameraRig } from "./renderer/camera-rig";
import { createCapMeshes } from "./renderer/cap-meshes";
import { createClipState } from "./renderer/clip-material";
import { createElementMarks } from "./renderer/element-marks";
import { createFrameLoop } from "./renderer/frame-loop";
import { createGhostLines } from "./renderer/ghost-lines";
import { createIssuePicker } from "./renderer/issue-picking";
import { createLayerRuntime } from "./renderer/layer-runtime";
import { applyStageLook, createRenderPasses } from "./renderer/render-passes";
import { createSceneMembership } from "./renderer/scene-membership";
import { createThumbnails } from "./renderer/thumbnails";
import { disposeTree, fitLines, mark, mountCanvas, sceneLights } from "./renderer/utils";
import { setVeilLook, veilMaterial, veilUniforms } from "./veil";

export function createRenderer(mount: HTMLElement, initialMeshes: SceneMeshes, wheelHost = mount) {
  mark("build-start", { instances: 0 });
  const renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));

  let look: Look = LOOK.read();
  let grounds = sceneGrounds(mount, look);
  let attention = attentionColours(mount);
  // Shared by reference with the outline pass: re-tinted in place, never replaced.
  const { ground, ink } = grounds;
  const isDark = () => ground.getHSL({ h: 0, s: 0, l: 0 }).l < 0.5;
  renderer.setClearColor(ground);

  const canvas = mountCanvas(mount, renderer);

  let bounds = initialMeshes.bounds;
  const origin = new THREE.Vector3(...center(bounds));
  const scene = new THREE.Scene();
  scene.matrixWorldAutoUpdate = false;
  const { hemisphere, sun } = sceneLights();
  scene.add(hemisphere, sun);

  const outline = createOutline(renderer, attention, ground);
  const glow = createGlow(renderer);
  const occluded = { value: look.depth.occludedAlpha };
  const clip = createClipState(origin);
  const veil = veilUniforms();
  let contextRadiusFt: number | undefined;
  let contextMode: ContextMode = "glass";

  const material = new THREE.MeshLambertMaterial({ ...GROUND_MATERIAL, side: THREE.DoubleSide });
  clip.applyClip(material);
  veilMaterial(material, veil, "tier");
  const idState = idUniforms();
  writeElementIds(material, idState);
  const ids = createIdBuffer(renderer);
  const edges = createEdgePass(ids);

  const ghosts = createGhostLines({
    scene,
    origin,
    ink,
    lineAlpha: look.veil.lineAlpha,
    applyClip: clip.applyClip,
    veil,
  });
  const caps = createCapMeshes({
    scene,
    origin,
    applyClip: clip.applyClip,
    veil,
    idState,
    onTint: (id) => marks.tint(id),
    onIdsDirty: () => passes.invalidateIds(),
  });
  const passes = createRenderPasses({
    renderer,
    scene,
    material,
    veil,
    idState,
    ids,
    edges,
    caps,
    getState: () => ({
      batch: membership.state().batch,
      contextMode,
      hasContext: marks.hasContext(),
      hasShell: marks.hasShell(),
      hasStub: marks.hasStub(),
    }),
  });
  const cameraRig = createCameraRig({
    mount,
    canvas,
    wheelHost,
    getBounds: () => bounds,
    getLook: () => look,
    getSize: () => frameLoop.size(),
    onRender: () => frameLoop.render(),
    onThumbsStale: () => thumbnails.markStale(),
  });
  const thumbnails = createThumbnails({
    renderer,
    canvas,
    getSize: () => frameLoop.size(),
    getBounds: () => bounds,
    getSubjectBounds: () => cameraRig.subjectBounds(),
    getPlane: () => cameraRig.planeState(),
    getOrbitCamera: () => cameraRig.orbitCamera(),
    getOrthoCamera: () => cameraRig.orthoCamera(),
    placePlane: cameraRig.placePlane,
    drawScene: (shown) => passes.drawScene(shown),
    onRender: () => frameLoop.render(),
  });
  const marks = createElementMarks({
    scene,
    origin,
    applyClip: clip.applyClip,
    veil,
    caps,
    ghosts,
    getLook: () => look,
    getGrounds: () => grounds,
    isDark,
    getAttention: () => attention,
    getState: () => membership.state(),
    getClipPreview: () => !!clip.volume()?.preview,
    onIdsDirty: () => passes.invalidateIds(),
    onLayerRevision: () => layerRuntime.bumpRevision(),
    onThumbsStale: () => thumbnails.markStale(),
    onRender: () => frameLoop.render(),
  });
  const layerRuntime = createLayerRuntime({
    scene,
    applyClip: clip.applyClip,
    veil,
    occluded,
    getLook: () => look,
    getInk: () => ink,
    clipContains: clip.contains,
    isElementShown: (key) => membership.isElementShown(key),
    selectedIds: marks.selectedIds,
    litIds: marks.litIds,
    getSize: () => frameLoop.size(),
    onRender: () => frameLoop.render(),
    onThumbsStale: () => thumbnails.markStale(),
  });
  const issuePicker = createIssuePicker({
    canvas,
    getCamera: () => cameraRig.active(),
    getPlaneHeight: () =>
      cameraRig.planeState() ? cameraRig.orthoCamera().top - cameraRig.orthoCamera().bottom : null,
    getOrbitViewHeight: () => cameraRig.orbitViewHeight(),
    getSize: () => frameLoop.size(),
    clipContains: clip.contains,
    getLayers: () => layerRuntime.entries(),
    getReachSegments: (key) => layerRuntime.reachSegments(key),
    getLitIssue: () => layerRuntime.litIssue(),
    getFocusedIssue: () => layerRuntime.focusedIssue(),
    setReachedIssue: (next) => layerRuntime.setReachedIssue(next),
  });

  const rebuildGhosts = () => {
    const s = membership.state();
    ghosts.rebuild({
      field: s.field,
      fieldRevision: s.fieldRevision,
      byId: s.byId,
      batch: s.batch,
    });
  };
  const rebuildCaps = () => {
    const s = membership.state();
    caps.rebuild({
      clipVolume: clip.volume(),
      capMode: look.section.cap,
      meshes: s.meshes,
      byId: s.byId,
      paints: s.paints,
      paintBy: s.paintBy,
      batch: s.batch,
    });
  };
  const applyStage = () => {
    attention = attentionColours(mount);
    applyStageLook({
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
    });
    passes.invalidateIds();
  };

  const membership = createSceneMembership({
    initialMeshes,
    renderer,
    scene,
    origin,
    material,
    veil,
    ids,
    canvas,
    getBounds: () => bounds,
    getActiveCamera: () => cameraRig.active(),
    getContextMode: () => contextMode,
    clipContains: clip.contains,
    intersectCap: caps.intersect,
    refreshIds: passes.refreshIds,
    onClear() {
      marks.clear();
      ghosts.clear();
      passes.invalidateIds();
      caps.clear();
      rebuildGhosts();
    },
    onCommit({ preserveLayers, ghosts: nextGhosts, subjectBounds }) {
      if (!preserveLayers) layerRuntime.setLayers([]);
      caps.clear();
      ghosts.setGhosts(nextGhosts);
      passes.invalidateIds();
      marks.onCommit();
      cameraRig.setSubjectBounds(
        subjectBounds ?? (preserveLayers ? cameraRig.subjectBounds() : null),
      );
      applyStage();
      marks.applyVisibility();
      rebuildCaps();
      thumbnails.markStale();
      cameraRig.moves.dispatchEvent({ type: "change" });
      frameLoop.render();
    },
  });

  const frameLoop = createFrameLoop({
    mount,
    renderer,
    canvas,
    getActiveCamera: () => cameraRig.active(),
    getStats: () => membership.stats(),
    onMeasure(size) {
      glow.setSize(size.width, size.height);
      outline.setSize(size.width, size.height);
      fitLines(scene, size.width, size.height);
      cameraRig.resize(size);
      thumbnails.markStale();
    },
    onTick(startedMs, size) {
      const returning = cameraRig.step(startedMs, size);
      const animate = layerRuntime.step(startedMs);
      marks.syncOutlines();
      scene.updateMatrixWorld();
      thumbnails.drawIfStale();
      const shown = cameraRig.active();
      const lines = edges.on() && membership.state().byId.length > 0;
      if (lines) passes.refreshIds(shown);
      passes.drawScene(
        shown,
        () => {
          if (layerRuntime.glowing()) glow.render(scene, shown, () => passes.seedOccluders(shown));
          if (marks.outlined.children.length)
            outline.render(scene, shown, marks.outlined, () => passes.seedOccluders(shown));
        },
        lines,
      );
      return animate || returning;
    },
  });

  applyStage();
  frameLoop.start();

  const applyLook = () => {
    layerRuntime.bumpRevision();
    const next = sceneGrounds(mount, look);
    ground.copy(next.ground);
    ink.copy(next.ink);
    grounds = { ...next, ground, ink };
    applyStage();
    marks.retintAll();
    thumbnails.markStale();
    marks.applyVisibility();
  };
  const theme = new MutationObserver(applyLook);
  theme.observe(document.documentElement, { attributes: true, attributeFilter: ["style"] });

  const clear = () => {
    layerRuntime.setLayers([]);
    membership.clear();
  };

  return {
    clear,
    frameBounds: () => bounds,
    setFrameBounds(next: typeof bounds) {
      if (bounds === next) return;
      bounds = next;
      applyStage();
      frameLoop.render();
    },
    stage: membership.stage,
    canvas,
    still: frameLoop.still,
    gestureSize: cameraRig.gestureSize,
    moves: cameraRig.moves,
    pickElement: membership.pickElement,
    pickElementSoon: membership.pickElementSoon,
    pick: membership.pick,
    pickIssue: issuePicker.pickIssue,
    lightIssue: layerRuntime.lightIssue,
    reach: issuePicker.reach,
    viewport: cameraRig.viewport,
    setOrbitPivot: cameraRig.setOrbitPivot,
    setViewport: cameraRig.setViewport,
    limitViewport: cameraRig.limitViewport,
    recoverViewport: cameraRig.recoverViewport,
    plane: cameraRig.plane,
    setPlane: cameraRig.setPlane,
    setThumbs: thumbnails.setThumbs,
    setOnFrame: frameLoop.setOnFrame,
    reportFrame: frameLoop.reportFrame,
    paint: marks.paint,
    hoverElement: marks.hoverElement,
    setLook(next: Look) {
      if (next === look) return;
      const changedBounds =
        next.camera.zoomOutFactor !== look.camera.zoomOutFactor ||
        next.camera.panMargin !== look.camera.panMargin;
      look = next;
      applyLook();
      rebuildCaps();
      if (changedBounds) cameraRig.returnInside();
    },
    setContextMode(mode: ContextMode = "glass", radiusFt?: number) {
      if (mode === contextMode && radiusFt === contextRadiusFt) return;
      contextRadiusFt = radiusFt;
      contextMode = mode;
      setVeilLook(veil, look.veil, contextRadiusFt);
      ghosts.setMode(mode);
      rebuildGhosts();
      passes.invalidateIds();
      thumbnails.markStale();
      frameLoop.render();
    },
    setHues: marks.setHues,
    setAppearance: marks.setAppearance,
    setClip(
      volume: ClipVolume | null | undefined,
      sourceBounds = membership.state().meshes.bounds,
    ) {
      if (!clip.setClip(volume, sourceBounds)) return;
      layerRuntime.bumpRevision();
      rebuildCaps();
      thumbnails.markStale();
      frameLoop.render();
    },
    setLayers: layerRuntime.setLayers,
    dispose() {
      mark("dispose");
      clear();
      frameLoop.dispose();
      layerRuntime.dispose();
      theme.disconnect();
      cameraRig.dispose();
      membership.dispose();
      material.dispose();
      veil.veilField.value.dispose();
      passes.dispose();
      disposeTree(scene);
      scene.clear();
      glow.dispose();
      outline.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
      canvas.remove();
    },
  };
}

export type SceneRenderer = ReturnType<typeof createRenderer>;
