import { paintOf } from "@pe/web-kernel/scene/grounds";
import { boundsOfInstances, center } from "@pe/web-kernel/scene/orbit";
import {
  SceneMeshes,
  type Bounds,
  type ContextMode,
  type Paint as InstancePaint,
  type PaintOf,
  type Pick,
  type SceneInstance,
} from "@pe/web-kernel/scene/types";
import * as THREE from "three";
import { FaceBatches, isGhost, prepareFaceBatches, uploadFaceBatches } from "../face-batches";
import { OCCLUDER_LAYER } from "../glow";
import { ID_LAYER, type ElementCode, type IdBuffer } from "../id-pass";
import { pixelAt, rayAt } from "../picking";
import type { PreparedGeometry } from "../prepare-geometry";
import { planPaint, type ScenePlan } from "../scene-plan";
import { setVeilField, type VeilField, type VeilUniforms } from "../veil";
import { CONTEXT_LAYER, mark, SHELL_LAYER, STUB_LAYER } from "./utils";

const EMPTY_FIELD = (): VeilField => ({
  data: new Uint8Array([255]),
  dims: [1, 1, 1],
  min: [0, 0, 0],
  cellFt: 1,
});

export function createSceneMembership(opts: {
  initialMeshes: SceneMeshes;
  renderer: THREE.WebGLRenderer;
  scene: THREE.Scene;
  origin: THREE.Vector3;
  material: THREE.MeshLambertMaterial;
  veil: VeilUniforms;
  ids: IdBuffer;
  canvas: HTMLCanvasElement;
  getBounds: () => Bounds;
  getActiveCamera: () => THREE.Camera;
  getContextMode: () => ContextMode;
  clipContains: (point: readonly number[]) => boolean;
  intersectCap: (
    id: number,
    ray: THREE.Ray,
    kept: (point: THREE.Vector3) => boolean,
  ) => THREE.Vector3 | undefined;
  refreshIds: (shown: THREE.Camera) => void;
  onCommit: (info: {
    preserveLayers: boolean;
    ghosts: number[];
    subjectBounds: Bounds | null;
  }) => void;
  onClear: () => void;
}) {
  const {
    initialMeshes,
    renderer,
    scene,
    origin,
    material,
    veil,
    ids,
    canvas,
    getBounds,
    getActiveCamera,
    getContextMode,
    clipContains,
    intersectCap,
    refreshIds,
    onCommit,
    onClear,
  } = opts;

  let meshes = new SceneMeshes(new Float32Array(), initialMeshes.bounds, []);
  let batch = new FaceBatches(undefined, undefined, []);
  const byId: SceneInstance[] = [];
  let paintBy: PaintOf | undefined;
  const paints: InstancePaint[] = [];
  const batchIdByKey = new Map<string, number>();
  // Viewport construction has no membership work. Replacements are prepared off-thread in stage().
  let field: VeilField = EMPTY_FIELD();
  let fieldRevision = 0;
  setVeilField(veil, field);

  /** The element an id pixel names. Context is a surface the pointer can meet only as the glass
   * pane: in lines mode its pixels carry lines, never a pick. */
  const elementOf = (code: ElementCode | null): SceneInstance | null => {
    if (!code || (code.context && getContextMode() !== "glass")) return null;
    const id = batch.elementAt(code.translucent, code.instance);
    return id === undefined ? null : (byId[id] ?? null);
  };

  const pickElement = (at: { clientX: number; clientY: number }): SceneInstance | null => {
    if (!byId.length) return null;
    refreshIds(getActiveCamera());
    const pixel = pixelAt(canvas, at, ids.width(), ids.height());
    return pixel ? elementOf(ids.read(pixel.x, pixel.y)) : null;
  };

  return {
    state: () => ({
      meshes,
      batch,
      byId,
      paints,
      paintBy,
      batchIdByKey,
      field,
      fieldRevision,
      setPaintBy(next: PaintOf) {
        paintBy = next;
      },
    }),
    isElementShown: (key: string) => {
      const id = batchIdByKey.get(key);
      return id !== undefined && batch.getVisibleAt(id);
    },
    stats: () => ({
      instances: byId.length,
      focus: byId.filter((i) => i.focus).length,
    }),
    clear() {
      batch.disposeExcept();
      batch = new FaceBatches(undefined, undefined, []);
      byId.length = 0;
      paints.length = 0;
      batchIdByKey.clear();
      meshes = new SceneMeshes(new Float32Array(), getBounds(), []);
      paintBy = undefined;
      field = EMPTY_FIELD();
      fieldRevision++;
      setVeilField(veil, field);
      onClear();
    },
    stage: async (
      plan: ScenePlan,
      ready: PreparedGeometry,
      signal: AbortSignal,
      preserveLayers = false,
    ) => {
      const next = plan.meshes;
      const check = () => signal.throwIfAborted();
      check();
      const nextRoles = plan.roles;
      const incoming = await prepareFaceBatches(
        next,
        ready,
        nextRoles,
        material,
        preserveLayers ? batch : undefined,
        check,
      );
      try {
        await uploadFaceBatches(renderer, incoming, batch, getActiveCamera(), check);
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
          batch.disposeExcept(incoming);
          batch = incoming;
          meshes = next;
          origin.fromArray(center(next.bounds));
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
          const ghosts = byId.flatMap((i, id) => (isGhost(paints[id]!, i) ? [id] : []));
          field = ready.field;
          fieldRevision++;
          setVeilField(veil, field);
          const subjectBounds = boundsOfInstances(
            meshes,
            (i) => paintOf(i, paintBy).tier !== "context",
          );
          onCommit({ preserveLayers, ghosts, subjectBounds });
          mark("membership", { instances: byId.length, focus: byId.filter((i) => i.focus).length });
        },
      };
    },
    pickElement,
    /** The same element without waiting on the GPU, for the moving pointer. It resolves a frame
     * or two later; an answer for a scene that was replaced meanwhile is null. */
    pickElementSoon: async (at: { clientX: number; clientY: number }) => {
      if (!byId.length) return null;
      refreshIds(getActiveCamera());
      const pixel = pixelAt(canvas, at, ids.width(), ids.height());
      if (!pixel) return null;
      const asked = batch;
      const code = await ids.readSoon(pixel.x, pixel.y);
      return asked === batch ? elementOf(code) : null;
    },
    /** A click's hit: the element from the id buffer, then the world point where the pointer's
     * ray first meets that one element's surviving surface (its own triangles or its cut face). */
    pick: (at: { clientX: number; clientY: number }): Pick | null => {
      const instance = pickElement(at);
      const ray = instance && rayAt(canvas, at, getActiveCamera());
      if (!instance || !ray) return null;
      const id = batchIdByKey.get(instance.key)!;
      const kept = (point: THREE.Vector3) => clipContains(point.toArray());
      let point = batch.pointOn(id, ray, kept);
      const cut = intersectCap(id, ray, kept);
      if (
        cut &&
        (!point ||
          cut.distanceToSquared(ray.origin) <
            new THREE.Vector3(...point).distanceToSquared(ray.origin))
      )
        point = cut.toArray();
      // The pixel is the element's, so a ray that grazes past every triangle still names it:
      // answer with the ray's closest approach to the element.
      const box = point ? null : boundsOfInstances(meshes, (i) => i === instance);
      return {
        instance,
        point:
          point ??
          ray
            .closestPointToPoint(
              new THREE.Vector3(...center(box ?? getBounds())),
              new THREE.Vector3(),
            )
            .toArray(),
      };
    },
    dispose() {
      batch.disposeExcept();
    },
  };
}
