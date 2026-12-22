import { browserHasDocument } from "@pe/web-kernel/shell/browser-address";
import type { SceneMeshes } from "@pe/web-kernel/scene/types";
import { browserAddress } from "#/route/url";
import type { PreparedGeometry } from "./prepare-geometry";
import type { Psc1Metadata } from "./psc1";

const MAX_DECODED_BYTES = 768 * 1024 * 1024;
const MAX_DECODED_SCENES = 32;

type CachedSceneData = { metadata: Psc1Metadata; metadataBytes?: number; positions: Float32Array };
type Entry<T> = { value: T; bytes: number; optional: boolean };

const sumBytes = <T>(map: Map<string, Entry<T>>) => {
  let n = 0;
  for (const e of map.values()) n += e.bytes;
  return n;
};

const decodedBytesOf = (d: CachedSceneData) =>
  d.positions.buffer.byteLength +
  d.positions.byteLength * 4 +
  (d.metadataBytes ?? JSON.stringify(d.metadata).length) * 2 +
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
  map.delete(victim);
  return true;
}

class SceneResourceCache {
  readonly maxDecodedBytes: number;
  readonly maxDecodedScenes: number;
  #decoded = new Map<string, Entry<CachedSceneData>>();
  #prepared = new Map<string, Entry<PreparedGeometry>>();
  #meshIds = new WeakMap<SceneMeshes, number>();
  #meshSeq = 0;

  constructor(opts: { maxDecodedBytes?: number; maxDecodedScenes?: number } = {}) {
    this.maxDecodedBytes = opts.maxDecodedBytes ?? MAX_DECODED_BYTES;
    this.maxDecodedScenes = opts.maxDecodedScenes ?? MAX_DECODED_SCENES;
  }

  getDecoded<T extends CachedSceneData>(id: string): T | undefined {
    const entry = this.#decoded.get(id);
    if (!entry) return undefined;
    this.#decoded.delete(id);
    this.#decoded.set(id, entry);
    return entry.value as T;
  }

  putDecoded<T extends CachedSceneData>(id: string, data: T): T {
    const bytes = decodedBytesOf(data);
    if (bytes > this.maxDecodedBytes)
      throw Error("Scene exceeds the resident geometry budget. Narrow the scope.");
    this.#decoded.delete(id);
    this.#decoded.set(id, {
      value: data,
      bytes,
      optional: data.metadata.elements.some((e) => !e.focus),
    });
    this.#trim();
    performance.mark("scene:decoded", { detail: this.snapshot() });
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
          headroom: s.headroomBytes,
          entries: this.#prepared.size,
        },
      });
    }
    return entry?.value;
  }

  putPrepared(key: string, data: PreparedGeometry, optional = false): void {
    this.#prepared.delete(key);
    this.#prepared.set(key, { value: data, bytes: preparedBytesOf(data), optional });
    this.#trim();
  }

  snapshot() {
    const decodedBytes = sumBytes(this.#decoded);
    const preparedBytes = sumBytes(this.#prepared);
    return {
      decodedBytes,
      decodedScenes: this.#decoded.size,
      preparedBytes,
      preparedEntries: this.#prepared.size,
      headroomBytes: Math.max(0, this.maxDecodedBytes - decodedBytes - preparedBytes),
      maxDecodedBytes: this.maxDecodedBytes,
    };
  }

  #trim(): void {
    const over = () => sumBytes(this.#decoded) + sumBytes(this.#prepared) > this.maxDecodedBytes;
    while (over() && evictOne(this.#prepared));
    while ((this.#decoded.size > this.maxDecodedScenes || over()) && evictOne(this.#decoded));
  }
}

export const sceneCache = new SceneResourceCache();
