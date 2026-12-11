/**
 * Unified GPU-budgeted LRU resource cache for decoded PSC1 scenes, prepared worker geometry,
 * and active WebGL/CPU allocations. Owns admission, eviction, disposal hooks, and diagnostics.
 */
import * as THREE from "three";
import { browserHasDocument } from "@pe/web-kernel/shell/browser-address";
import type { SceneMeshes } from "@pe/web-kernel/scene/types";
import { browserAddress } from "#/route/url";
import type { PreparedGeometry } from "./prepare-geometry";
import type { Psc1Metadata } from "./psc1";

const MAX_DECODED_BYTES = 512 * 1024 * 1024;
const MAX_DECODED_SCENES = 32;
const MAX_PREPARED_BYTES = 32 * 1024 * 1024;

export type CachedSceneData = { metadata: Psc1Metadata; positions: Float32Array };
export type ResourceHandle = { release(): void };
export type GpuObjectHandle = { refresh(): void; release(): void };
type Entry<T> = { value: T; bytes: number; optional: boolean; onEvict?: () => void };

const sumBytes = <T>(map: Map<string, Entry<T>>) => {
  let n = 0;
  for (const e of map.values()) n += e.bytes;
  return n;
};

const decodedBytesOf = (d: CachedSceneData) =>
  d.positions.buffer.byteLength +
  d.positions.byteLength * 4 +
  JSON.stringify(d.metadata).length * 2 +
  d.metadata.elements.length * 256;

function preparedBytesOf(d: PreparedGeometry) {
  const buffers = new Set<ArrayBufferLike>([
    d.positions.buffer,
    d.normals.buffer,
    d.continuation.buffer,
    d.field.data.buffer,
    ...d.edges.flatMap((e) => (e ? [e.buffer] : [])),
  ]);
  let total = JSON.stringify([d.boxes, d.spheres, d.angles]).length * 2;
  for (const b of buffers) total += b.byteLength;
  return total;
}

const sourcesChanged = (a: Psc1Metadata["evidence"], b: Psc1Metadata["evidence"]) =>
  a.sources.length !== b.sources.length ||
  a.sources.some(
    (x) =>
      !b.sources.some(
        (y) =>
          x.placement.hostDocumentKey === y.placement.hostDocumentKey &&
          x.placement.linkUniqueId === y.placement.linkUniqueId &&
          x.documentKey === y.documentKey &&
          x.availability === y.availability &&
          JSON.stringify([x.revision, x.toHost]) === JSON.stringify([y.revision, y.toHost]),
      ),
  );

export function gpuBytesOf(root: THREE.Object3D, textures: readonly THREE.Texture[] = []): number {
  const seen = new Set<object>();
  let total = 0;
  const add = (owner: object, bytes: number) => {
    if (!seen.has(owner)) {
      seen.add(owner);
      total += bytes;
    }
  };
  const addTex = (tex: THREE.Texture) => {
    const data: unknown = tex.image && Reflect.get(tex.image, "data");
    if (ArrayBuffer.isView(data)) add(tex, data.byteLength);
  };
  root.traverse((obj) => {
    const geo = (obj as THREE.Mesh).geometry;
    if (geo) {
      for (const attr of [...Object.values(geo.attributes), geo.index]) {
        if (!attr) continue;
        const s = attr instanceof THREE.InterleavedBufferAttribute ? attr.data : attr;
        add(s, s.array.byteLength);
      }
    }
    if (obj instanceof THREE.BatchedMesh) {
      for (const k of ["_matricesTexture", "_indirectTexture", "_colorsTexture"]) {
        const v: unknown = Reflect.get(obj, k);
        if (v instanceof THREE.Texture) addTex(v);
      }
    }
  });
  for (const tex of textures) addTex(tex);
  return total;
}

function evictOne<T>(map: Map<string, Entry<T>>): boolean {
  let victim: string | undefined;
  for (const [key, entry] of map) {
    if (entry.optional) {
      victim = key;
      break;
    }
    victim ??= key;
  }
  if (victim === undefined) return false;
  const entry = map.get(victim)!;
  map.delete(victim);
  entry.onEvict?.();
  return true;
}

export class SceneResourceCache {
  readonly maxDecodedBytes: number;
  readonly maxDecodedScenes: number;
  readonly maxPreparedBytes: number;
  #decoded = new Map<string, Entry<CachedSceneData>>();
  #prepared = new Map<string, Entry<PreparedGeometry>>();
  #meshIds = new WeakMap<SceneMeshes, number>();
  #meshSeq = 0;
  #gpu = new Map<object, number>();
  #activeBuffers = new Set<readonly ArrayBufferLike[]>();

  constructor(
    opts: { maxDecodedBytes?: number; maxDecodedScenes?: number; maxPreparedBytes?: number } = {},
  ) {
    this.maxDecodedBytes = opts.maxDecodedBytes ?? MAX_DECODED_BYTES;
    this.maxDecodedScenes = opts.maxDecodedScenes ?? MAX_DECODED_SCENES;
    this.maxPreparedBytes = opts.maxPreparedBytes ?? MAX_PREPARED_BYTES;
  }

  getDecoded<T extends CachedSceneData>(id: string): T | undefined {
    const entry = this.#decoded.get(id);
    if (!entry) return undefined;
    this.#decoded.delete(id);
    this.#decoded.set(id, entry);
    return entry.value as T;
  }

  putDecoded<T extends CachedSceneData>(id: string, data: T, onEvict?: () => void): T {
    const bytes = decodedBytesOf(data);
    if (bytes > this.maxDecodedBytes)
      throw Error("Scene exceeds the resident geometry budget. Narrow the scope.");
    const ev = data.metadata.evidence;
    for (const [key, entry] of this.#decoded) {
      const prev = entry.value.metadata.evidence;
      if (
        prev.documentKey === ev.documentKey &&
        (prev.revision !== ev.revision || sourcesChanged(prev, ev))
      ) {
        this.#decoded.delete(key);
        entry.onEvict?.();
      }
    }
    this.#decoded.delete(id);
    if (!data.metadata.completeness.complete) return data;
    this.#decoded.set(id, {
      value: data,
      bytes,
      optional: data.metadata.elements.some((e) => !e.focus),
      onEvict,
    });
    this.#trim();
    return data;
  }

  preparedKey(meshes: SceneMeshes, semantics: string): string {
    let id = this.#meshIds.get(meshes);
    if (id === undefined) this.#meshIds.set(meshes, (id = ++this.#meshSeq));
    return `${id}:${semantics}`;
  }

  getPrepared(key: string): PreparedGeometry | undefined {
    const entry = this.#prepared.get(key);
    if (entry) {
      this.#prepared.delete(key);
      this.#prepared.set(key, entry);
    }
    if (browserHasDocument() && browserAddress().searchParams.has("scenePerf")) {
      const s = this.snapshot();
      performance.mark("scene:derived-cache", {
        detail: {
          hit: !!entry,
          bytes: s.preparedBytes,
          headroom: s.preparedLimitBytes,
          entries: this.#prepared.size,
        },
      });
    }
    return entry?.value;
  }

  putPrepared(key: string, data: PreparedGeometry, optional = false, onEvict?: () => void): void {
    this.#prepared.delete(key);
    this.#prepared.set(key, { value: data, bytes: preparedBytesOf(data), optional, onEvict });
    this.#trim();
  }

  trackGpu(key: object, bytes: number): ResourceHandle {
    this.#gpu.set(key, bytes);
    return { release: () => void this.#gpu.delete(key) };
  }

  ownGpu(root: THREE.Object3D): GpuObjectHandle {
    const key = {};
    const refresh = () => void this.#gpu.set(key, gpuBytesOf(root));
    const release = () => void this.#gpu.delete(key);
    refresh();
    (root as THREE.Mesh).geometry?.addEventListener("dispose", release);
    return { refresh, release };
  }

  trackBuffers(buffers: readonly ArrayBufferLike[]): ResourceHandle {
    this.#activeBuffers.add(buffers);
    return { release: () => void this.#activeBuffers.delete(buffers) };
  }

  clear(): void {
    for (const e of this.#decoded.values()) e.onEvict?.();
    for (const e of this.#prepared.values()) e.onEvict?.();
    this.#decoded.clear();
    this.#prepared.clear();
  }

  snapshot() {
    const decodedBytes = sumBytes(this.#decoded);
    const preparedBytes = sumBytes(this.#prepared);
    let gpuEstimateBytes = 0;
    for (const b of this.#gpu.values()) gpuEstimateBytes += b;
    const unique = new Set<ArrayBufferLike>();
    for (const list of this.#activeBuffers) for (const b of list) unique.add(b);
    let activeBufferBytes = 0;
    for (const b of unique) activeBufferBytes += b.byteLength;
    const preparedLimitBytes = Math.min(
      this.maxPreparedBytes,
      Math.max(0, this.maxDecodedBytes - decodedBytes),
    );
    return {
      decodedBytes,
      decodedScenes: this.#decoded.size,
      preparedBytes,
      preparedEntries: this.#prepared.size,
      preparedLimitBytes,
      gpuEstimateBytes,
      activeBufferBytes,
      maxDecodedBytes: this.maxDecodedBytes,
      overageBytes: Math.max(
        0,
        decodedBytes + preparedBytes + gpuEstimateBytes - this.maxDecodedBytes,
      ),
      driverBytes: null,
    };
  }

  diagnostics() {
    return {
      memory: this.snapshot(),
      policy:
        "512MiB decoded artifact budget (32MiB derived prepared cap); active workspace may exceed it. Not a process-memory or VRAM cap.",
    };
  }

  #trim(): void {
    while (
      (this.#decoded.size > this.maxDecodedScenes ||
        sumBytes(this.#decoded) > this.maxDecodedBytes) &&
      evictOne(this.#decoded)
    );
    const limit = Math.min(
      this.maxPreparedBytes,
      Math.max(0, this.maxDecodedBytes - sumBytes(this.#decoded)),
    );
    while (sumBytes(this.#prepared) > limit && evictOne(this.#prepared));
  }
}

export const sceneCache = new SceneResourceCache();
