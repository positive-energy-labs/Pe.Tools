import { GROUND_MATERIAL, paintOf } from "@pe/web-kernel/scene/grounds";
import { rebaseCaps } from "@pe/web-kernel/scene/section";
import type {
  ClipVolume,
  Paint,
  PaintOf,
  SceneInstance,
  SceneMeshes,
} from "@pe/web-kernel/scene/types";
import * as THREE from "three";
import type { FaceBatches } from "../face-batches";
import { ID_LAYER, writeElementIds, type IdUniforms } from "../id-pass";
import { sectionCaps } from "../section-caps";
import { veilMaterial, type VeilUniforms } from "../veil";
import { CONTEXT_LAYER, disposeTree, SHELL_LAYER } from "./utils";

export function createCapMeshes(opts: {
  scene: THREE.Scene;
  origin: THREE.Vector3;
  applyClip: (target: THREE.Material) => void;
  veil: VeilUniforms;
  idState: IdUniforms;
  onTint: (id: number) => void;
  onIdsDirty: () => void;
}) {
  const { scene, origin, applyClip, veil, idState, onTint, onIdsDirty } = opts;
  const caps = new Map<number, THREE.Mesh<THREE.BufferGeometry, THREE.MeshLambertMaterial>>();
  let capStamp = "";
  const capRay = new THREE.Raycaster();
  capRay.layers.enableAll();

  const clear = () => {
    caps.forEach((cap) => {
      scene.remove(cap);
      disposeTree(cap);
    });
    caps.clear();
    capStamp = "";
  };

  return {
    clear,
    setDepthWrite(depthWrite: boolean) {
      caps.forEach((cap) => {
        cap.material.depthWrite = depthWrite;
      });
    },
    materials: () => Array.from(caps.values(), (cap) => cap.material),
    setVisible(id: number, visible: boolean) {
      const cap = caps.get(id);
      if (cap) cap.visible = visible;
    },
    tint(id: number, color: THREE.Color, alpha: number) {
      const cap = caps.get(id);
      if (!cap) return;
      cap.material.color.copy(color);
      cap.material.opacity = alpha;
    },
    intersect: (id: number, ray: THREE.Ray, kept: (point: THREE.Vector3) => boolean) => {
      const cap = caps.get(id);
      if (!cap?.visible) return undefined;
      capRay.ray.copy(ray);
      return capRay.intersectObject(cap, false).find((hit) => kept(hit.point))?.point;
    },
    rebuild(args: {
      clipVolume: ClipVolume | null | undefined;
      capMode: string;
      meshes: SceneMeshes;
      byId: readonly SceneInstance[];
      paints: readonly Paint[];
      paintBy: PaintOf | undefined;
      batch: FaceBatches;
    }) {
      const { clipVolume, capMode, meshes, byId, paints, paintBy, batch } = args;
      const stamp = JSON.stringify([clipVolume?.section, capMode]);
      onIdsDirty();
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
      if (!clipVolume?.section || capMode === "open") return;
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
        onTint(id);
      }
    },
  };
}

export type CapMeshes = ReturnType<typeof createCapMeshes>;
