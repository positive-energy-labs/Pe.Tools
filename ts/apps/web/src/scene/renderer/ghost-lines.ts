import { primitiveMatrix } from "@pe/web-kernel/scene/primitives";
import type { ContextMode, SceneInstance } from "@pe/web-kernel/scene/types";
import * as THREE from "three";
import type { FaceBatches } from "../face-batches";
import { veilDistance, veilMaterial, type VeilField, type VeilUniforms } from "../veil";

/** The twelve edges of a unit box, as corner index pairs (bit n = the +half on axis n). */
const GHOST_EDGES = [0, 1, 2, 3, 4, 5, 6, 7, 0, 2, 1, 3, 4, 6, 5, 7, 0, 4, 1, 5, 2, 6, 3, 7];

export function createGhostLines(opts: {
  scene: THREE.Scene;
  origin: THREE.Vector3;
  ink: THREE.Color;
  lineAlpha: number;
  applyClip: (target: THREE.Material) => void;
  veil: VeilUniforms;
}) {
  const { scene, origin, ink, lineAlpha, applyClip, veil } = opts;

  // A context bounds proxy is a ghost: hairline box edges, faded per fragment by the veil field.
  // True context shapes get their lines from the edge pass like everything else.
  const contextMaterial = new THREE.LineBasicMaterial({
    color: ink,
    transparent: true,
    opacity: lineAlpha,
    depthWrite: false,
  });
  applyClip(contextMaterial);
  veilMaterial(contextMaterial, veil, "line");

  const contextLines = new THREE.LineSegments(new THREE.BufferGeometry(), contextMaterial);
  contextLines.frustumCulled = false;
  contextLines.renderOrder = 2;
  scene.add(contextLines);

  /** Context bounds proxies, by scene index: drawn as box edges, never as faces. */
  let ghosts: number[] = [];
  let ghostRevision = 0;
  let ghostStamp = "";
  const corner = new THREE.Vector3();

  return {
    setLook(nextInk: THREE.Color, nextAlpha: number) {
      contextMaterial.color.copy(nextInk);
      contextMaterial.opacity = nextAlpha;
    },
    setMode(mode: ContextMode) {
      contextLines.visible = mode !== "off";
    },
    setGhosts(ids: number[]) {
      ghosts = ids;
      ghostRevision++;
    },
    markDirty() {
      ghostRevision++;
    },
    clear() {
      ghosts = [];
      ghostRevision++;
    },
    /** The shown ghosts whose reach can show: a box is kept when its nearest possible point lies
     * inside the veil's far edge (one field read per box). The fragment fade does the rest. */
    rebuild(args: {
      field: VeilField;
      fieldRevision: number;
      byId: readonly SceneInstance[];
      batch: FaceBatches;
    }) {
      const { field, fieldRevision, byId, batch } = args;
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
      let at = 0;
      for (const id of kept) {
        // Bounds-centred like the batch, so a far-from-origin model keeps its hairlines steady.
        const matrix = primitiveMatrix(byId[id]!.primitive!, origin);
        for (const n of GHOST_EDGES) {
          corner
            .set(n & 1 ? 0.5 : -0.5, n & 2 ? 0.5 : -0.5, n & 4 ? 0.5 : -0.5)
            .applyMatrix4(matrix);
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
    },
  };
}

export type GhostLines = ReturnType<typeof createGhostLines>;
