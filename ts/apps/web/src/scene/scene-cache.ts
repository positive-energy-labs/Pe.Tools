/**
 * Budgeted LRU resource cache for decoded PSC1 scenes and prepared worker geometry.
 */
import { browserHasDocument } from "@pe/web-kernel/shell/browser-address";
import type { SceneMeshes } from "@pe/web-kernel/scene/types";
import { browserAddress } from "#/route/url";
import type { PreparedGeometry } from "./prepare-geometry";
import type { Psc1Metadata } from "./psc1";

const MAX_DECODED_BYTES = 768 * 1024 * 1024;
const MAX_DECODED_SCENES = 32;
const MAX_PREPARED_BYTES = 384 * 1024 * 1024;

type CachedSceneData = { metadata: Psc1Metadata; positions: Float32Array };
type Entry<T> = { value: T; bytes: number; optional: boolean };

const sumBytes = <T>(map: Map<string, Entry<T>>) => {
  let n = 0;
  for (const e of map.values()) n += e.bytes;
  return n;
};

const decodedBytesOf = (d: CachedSceneData) =>
  d.positions.buffer.byteLength + d.metadata.elements.length * 160;

function preparedBytesOf(d: PreparedGeometry) {
  const buffers = new Set<ArrayBufferLike>([
    d.positions.buffer,
    d.normals.buffer,
    d.continuation.buffer,
    d.field.data.buffer,
  ]);
  for (const edge of d.edges) {
    if (edge) buffers.add(edge.buffer);
  }
  let total = (d.boxes.length + d.spheres.length + d.angles.length) * 8;
  for (const box of d.boxes) {
    if (box) total += 64;
  }
  for (const sphere of d.spheres) {
    if (sphere) total += 48;
  }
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

export class SceneResourceCache {
  readonly maxDecodedBytes: number;
  readonly maxDecodedScenes: number;
  readonly maxPreparedBytes: number;
  #decoded = new Map<string, Entry<CachedSceneData>>();
  #prepared = new Map<string, Entry<PreparedGeometry>>();
  #meshIds = new WeakMap<SceneMeshes, number>();
  #meshSeq = 0;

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

  putDecoded<T extends CachedSceneData>(id: string, data: T): T {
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
      }
    }
    this.#decoded.delete(id);
    this.#decoded.set(id, {
      value: data,
      bytes,
      optional:
        !data.metadata.completeness.complete || data.metadata.elements.some((e) => !e.focus),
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

  putPrepared(key: string, data: PreparedGeometry, optional = false): void {
    this.#prepared.delete(key);
    this.#prepared.set(key, { value: data, bytes: preparedBytesOf(data), optional });
    this.#trim();
  }

  snapshot() {
    const decodedBytes = sumBytes(this.#decoded);
    const preparedBytes = sumBytes(this.#prepared);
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
      maxDecodedBytes: this.maxDecodedBytes,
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
