import * as THREE from "three";
import type { PreparedGeometry } from "./prepare-geometry";
import type { Paint, SceneInstance, SceneMeshes } from "@pe/web-kernel/scene/types";
import { center } from "@pe/web-kernel/scene/orbit";
import { primitiveKey, primitiveMatrix, primitiveTemplate } from "@pe/web-kernel/scene/primitives";

type Part = {
  mesh: THREE.BatchedMesh;
  instances: readonly SceneInstance[];
  /** The scene index of each batch instance: what an element-id pixel decodes through. */
  ids: readonly number[];
  release(this: void): void;
};
/** The release closure must not capture the asynchronous preparation frame and its face arrays. */
function facePart(
  mesh: THREE.BatchedMesh,
  instances: readonly SceneInstance[],
  ids: readonly number[],
): Part {
  let owned = true;
  return {
    mesh,
    instances,
    ids,
    release() {
      if (!owned) return;
      owned = false;
      mesh.removeFromParent();
      mesh.dispose();
    },
  };
}
type Address = { part: Part; local: number };
const pause = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** A context bounds proxy is not the element's shape: it has no faces to shade, pick or cap, so
 * it never enters a batch. The renderer draws it as a hairline wireframe instead. */
export const isGhost = (paint: Pick<Paint, "tier">, instance: SceneInstance) =>
  paint.tier === "context" && instance.primitive?.kind === "oriented-box";

const triangle = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()] as const;
const local = new THREE.Ray();
const met = new THREE.Vector3();
const matrix = new THREE.Matrix4();
const inverse = new THREE.Matrix4();

/** Ownership follows the existing render passes, not focus/context membership. All shells and
 * context remain in ONE back-to-front sort; splitting those by owner would corrupt translucency.
 * Ghosts have no address: they keep a shown state and nothing else. */
export class FaceBatches {
  private readonly shown: boolean[] = [];
  constructor(
    readonly depth: Part | undefined,
    readonly translucent: Part | undefined,
    private readonly addresses: readonly (Address | undefined)[],
  ) {
    // A retained part keeps its instances' visibility across replacement: start from it.
    addresses.forEach((at, id) => {
      if (at) this.shown[id] = at.part.mesh.getVisibleAt(at.local);
    });
  }
  get parts() {
    return [this.depth, this.translucent].filter((p): p is Part => !!p);
  }
  getVisibleAt(id: number) {
    return this.shown[id] ?? true;
  }
  setVisibleAt(id: number, visible: boolean) {
    this.shown[id] = visible;
    const at = this.addresses[id];
    at?.part.mesh.setVisibleAt(at.local, visible);
  }
  setColorAt(id: number, color: THREE.Vector4) {
    const at = this.addresses[id];
    at?.part.mesh.setColorAt(at.local, color);
  }
  /** The instance's index within its batch: the number its element-id pixels carry. */
  localOf(id: number) {
    return this.addresses[id]?.local;
  }
  /** The scene index an element-id pixel names: its batch part and the instance within it. */
  elementAt(translucent: boolean, instance: number): number | undefined {
    return (translucent ? this.translucent : this.depth)?.ids[instance];
  }
  /**
   * Where a ray first meets one element's own triangles, in world feet. The picture's element-id
   * buffer already answered *which* element; this reads only that element's packed range, so the
   * point has exactly the drawn float32 rounding. `keep` drops hits a section cut removed.
   */
  pointOn(id: number, ray: THREE.Ray, keep: (point: THREE.Vector3) => boolean) {
    const at = this.addresses[id];
    if (!at) return null;
    const { mesh } = at.part;
    const range = mesh.getGeometryRangeAt(mesh.getGeometryIdAt(at.local))!;
    const positions = mesh.geometry.getAttribute("position");
    mesh.getMatrixAt(at.local, matrix).premultiply(mesh.matrixWorld);
    local.copy(ray).applyMatrix4(inverse.copy(matrix).invert());
    let nearest = Infinity;
    let point: [number, number, number] | null = null;
    const [a, b, c] = triangle;
    for (let i = range.start; i < range.start + range.count; i += 3) {
      a.fromBufferAttribute(positions, i);
      b.fromBufferAttribute(positions, i + 1);
      c.fromBufferAttribute(positions, i + 2);
      if (!local.intersectTriangle(a, b, c, false, met)) continue;
      met.applyMatrix4(matrix);
      const distance = ray.origin.distanceToSquared(met);
      if (distance >= nearest || !keep(met)) continue;
      nearest = distance;
      point = met.toArray();
    }
    return point;
  }
  addTo(scene: THREE.Scene) {
    for (const part of this.parts) scene.add(part.mesh);
  }
  disposeExcept(keep?: FaceBatches) {
    for (const part of this.parts) {
      if (keep?.parts.some((p) => p.mesh === part.mesh)) continue;
      part.release();
    }
  }
}

/** Compare the actual rendered coordinates and continuation distances. A stable Revit key alone
 * is not geometry identity. No old capture or worker result is retained by a reused GPU owner. */
async function matches(
  part: Part,
  indices: readonly number[],
  next: SceneMeshes,
  ready: PreparedGeometry,
  check: () => void,
) {
  if (indices.length !== part.instances.length) return false;
  const position = part.mesh.geometry.getAttribute("position");
  const continuation = part.mesh.geometry.getAttribute("continuationDistance");
  const origin = part.mesh.position.toArray();
  let started = performance.now();
  for (const [local, index] of indices.entries()) {
    const instance = next.instances[index]!,
      prior = part.instances[local]!;
    if (instance.key !== prior.key || instance.vertexCount !== prior.vertexCount) return false;
    if (instance.primitive || prior.primitive) {
      if (JSON.stringify(instance.primitive) !== JSON.stringify(prior.primitive)) return false;
      continue;
    }
    const range = part.mesh.getGeometryRangeAt(part.mesh.getGeometryIdAt(local))!;
    for (let n = 0; n < instance.vertexCount; n++) {
      for (let axis = 0; axis < 3; axis++)
        if (
          Math.fround(next.positions[(instance.firstVertex + n) * 3 + axis]! - origin[axis]!) !==
          position.array[(range.start + n) * 3 + axis]
        )
          return false;
      if (ready.continuation[instance.firstVertex + n] !== continuation.array[range.start + n])
        return false;
    }
    if (performance.now() - started > 8) {
      await pause();
      check();
      started = performance.now();
    }
  }
  return true;
}

export async function prepareFaceBatches(
  next: SceneMeshes,
  ready: PreparedGeometry,
  paints: readonly Paint[],
  material: THREE.Material,
  prior: FaceBatches | undefined,
  check: () => void,
) {
  const depth: number[] = [],
    translucent: number[] = [];
  paints.forEach((p, i) => {
    if (isGhost(p, next.instances[i]!)) return;
    (p.tier === "context" || p.tier === "envelope" ? translucent : depth).push(i);
  });
  const addresses: (Address | undefined)[] = [];
  const owned: Part[] = [];
  const make = async (indices: number[], retained?: Part): Promise<Part | undefined> => {
    if (!indices.length) return undefined;
    if (retained && (await matches(retained, indices, next, ready, check))) {
      // Refresh metadata without changing the old owner's picker before atomic publication.
      const part = {
        mesh: retained.mesh,
        instances: indices.map((i) => next.instances[i]!),
        ids: indices,
        release: retained.release,
      };
      indices.forEach((global, local) => {
        addresses[global] = { part, local };
      });
      return part;
    }
    const templates = new Map<string, THREE.BufferGeometry>();
    for (const index of indices) {
      const primitive = next.instances[index]!.primitive;
      if (primitive && !templates.has(primitiveKey(primitive))) {
        const geometry = primitiveTemplate(primitive);
        geometry.deleteAttribute("uv");
        geometry.setAttribute(
          "continuationDistance",
          new THREE.BufferAttribute(
            new Float32Array(geometry.getAttribute("position").count).fill(1e6),
            1,
          ),
        );
        templates.set(primitiveKey(primitive), geometry);
      }
    }
    const mesh = new THREE.BatchedMesh(
      indices.length,
      indices.reduce((n, i) => n + next.instances[i]!.vertexCount, 0) +
        [...templates.values()].reduce((n, g) => n + g.getAttribute("position").count, 0),
      0,
      material,
    );
    mesh.position.fromArray(center(next.bounds));
    const part = facePart(
      mesh,
      indices.map((i) => next.instances[i]!),
      indices,
    );
    owned.push(part);
    const geometryIds = new Map<string, number>();
    for (const [key, geometry] of templates) {
      geometryIds.set(key, mesh.addGeometry(geometry));
      geometry.dispose();
    }
    let started = performance.now();
    for (const [local, index] of indices.entries()) {
      check();
      const instance = next.instances[index]!,
        start = instance.firstVertex,
        end = start + instance.vertexCount;
      if (instance.primitive) {
        const id = mesh.addInstance(geometryIds.get(primitiveKey(instance.primitive))!);
        mesh.setMatrixAt(id, primitiveMatrix(instance.primitive, mesh.position));
      } else {
        const geometry = new THREE.BufferGeometry()
          .setAttribute(
            "position",
            new THREE.BufferAttribute(ready.positions.subarray(start * 3, end * 3), 3),
          )
          .setAttribute(
            "normal",
            new THREE.BufferAttribute(ready.normals.subarray(start * 3, end * 3), 3),
          )
          .setAttribute(
            "continuationDistance",
            new THREE.BufferAttribute(ready.continuation.subarray(start, end), 1),
          );
        const box = ready.boxes[index]!,
          sphere = ready.spheres[index]!;
        geometry.boundingBox = new THREE.Box3(
          new THREE.Vector3().fromArray(box),
          new THREE.Vector3().fromArray(box, 3),
        );
        geometry.boundingSphere = new THREE.Sphere(
          new THREE.Vector3().fromArray(sphere),
          sphere[3],
        );
        mesh.addInstance(mesh.addGeometry(geometry));
        geometry.dispose();
      }
      addresses[index] = { part, local };
      if (performance.now() - started > 8) {
        await pause();
        check();
        started = performance.now();
      }
    }
    return part;
  };
  try {
    const kept = await make(depth, prior?.depth);
    const glass = await make(translucent);
    check();
    return new FaceBatches(kept, glass, addresses);
  } catch (error) {
    for (const part of owned) part.release();
    throw error;
  }
}

/** Upload one attribute per task without drawing or clearing a pixel. Three uploads geometry
 * before testing material visibility. Borrow attributes, then detach them before disposing the
 * staging geometry so their buffers remain owned by the real batch. No private renderer APIs. */
export async function uploadFaceBatches(
  renderer: THREE.WebGLRenderer,
  incoming: FaceBatches,
  prior: FaceBatches,
  camera: THREE.Camera,
  check: () => void,
) {
  const material = new THREE.MeshBasicMaterial({ visible: false });
  const stage = new THREE.Scene();
  try {
    for (const part of incoming.parts) {
      if (prior.parts.some((p) => p.mesh === part.mesh)) continue;
      for (const [name, attribute] of Object.entries(part.mesh.geometry.attributes)) {
        check();
        const geometry = new THREE.BufferGeometry().setAttribute(name, attribute);
        const mesh = new THREE.Mesh(geometry, material);
        mesh.frustumCulled = false;
        stage.add(mesh);
        const clear = renderer.autoClear,
          sort = renderer.sortObjects;
        try {
          renderer.autoClear = false;
          renderer.sortObjects = false;
          renderer.render(stage, camera);
        } finally {
          renderer.autoClear = clear;
          renderer.sortObjects = sort;
          stage.remove(mesh);
          geometry.deleteAttribute(name);
          geometry.dispose();
        }
        await pause();
      }
    }
    check();
  } finally {
    material.dispose();
  }
}
