/**
 * What a layer draws, as a value. A `Layer3D` is a closure the page rebuilds whenever any of its
 * inputs changes identity (a route re-render, a camera save), usually to draw exactly what it drew
 * before. The renderer therefore compares layers by this signature of their built drawing, never
 * by object identity: an equal drawing keeps its GPU groups, batches and thumbnails untouched.
 */
import * as THREE from "three";
import type { Layer3D } from "@pe/web-kernel/scene/types";

/** Two independent 32-bit mixes over the same words: a collision needs both to agree. */
function hasher() {
  let a = 0x811c9dc5,
    b = 0x9e3779b9;
  const float = new Float64Array(1);
  const halves = new Uint32Array(float.buffer);
  const word = (n: number) => {
    a = Math.imul(a ^ n, 0x01000193);
    b = (Math.imul(b ^ (b >>> 15), 0x85ebca6b) + n) | 0;
  };
  const number = (n: number) => {
    float[0] = n;
    word(halves[0]!);
    word(halves[1]!);
  };
  const text = (s: string) => {
    word(s.length);
    for (let i = 0; i < s.length; i++) word(s.charCodeAt(i));
  };
  return {
    number,
    text,
    array(values: ArrayLike<number>) {
      word(values.length);
      // Float32 geometry hashes its bits directly; anything else goes through a double.
      if (values instanceof Float32Array && values.byteOffset % 4 === 0) {
        const bits = new Uint32Array(values.buffer, values.byteOffset, values.length);
        for (let i = 0; i < bits.length; i++) word(bits[i]!);
      } else for (let i = 0; i < values.length; i++) number(values[i]!);
    },
    done: () => `${(a >>> 0).toString(36)}.${(b >>> 0).toString(36)}`,
  };
}
type Hasher = ReturnType<typeof hasher>;

/** Identity and bookkeeping that differ between two builds of the same drawing. */
const SKIP = new Set(["uuid", "id", "version", "name", "userData"]);

function value(h: Hasher, v: unknown, depth = 0): void {
  if (v === null || v === undefined) return h.text(String(v));
  if (typeof v === "number") return h.number(v);
  if (typeof v === "boolean") return h.number(v ? 1 : 0);
  if (typeof v === "string") return h.text(v);
  if (typeof v !== "object") return;
  if (ArrayBuffer.isView(v)) return h.array(v as unknown as ArrayLike<number>);
  if (v instanceof THREE.Color) {
    h.number(v.r);
    h.number(v.g);
    h.number(v.b);
    return;
  }
  if (v instanceof THREE.Texture) return h.text(v.uuid);
  // Vectors, matrices, plain uniform holders and arrays: their own enumerable values, in key order.
  if (depth > 4) return;
  for (const key of Object.keys(v).sort()) {
    if (SKIP.has(key)) continue;
    h.text(key);
    value(h, (v as Record<string, unknown>)[key], depth + 1);
  }
}

function geometry(h: Hasher, g: THREE.BufferGeometry) {
  for (const name of Object.keys(g.attributes).sort()) {
    const attribute = g.attributes[name]!;
    h.text(name);
    h.number(attribute.itemSize);
    // An interleaved attribute shares its buffer's array; offset and stride tell them apart.
    const interleaved = attribute as THREE.InterleavedBufferAttribute;
    if (interleaved.isInterleavedBufferAttribute) {
      h.number(interleaved.offset);
      h.number(interleaved.data.stride);
    }
    h.array(attribute.array);
  }
  if (g.index) h.array(g.index.array);
  h.number(g.drawRange.start);
  h.number(Number.isFinite(g.drawRange.count) ? g.drawRange.count : -1);
  const instanced = g as THREE.InstancedBufferGeometry;
  if (instanced.isInstancedBufferGeometry)
    h.number(Number.isFinite(instanced.instanceCount) ? instanced.instanceCount : -1);
}

/** The built drawing under `root`: every object's placement, geometry and material values. */
function drawing(h: Hasher, root: THREE.Object3D) {
  root.traverse((object) => {
    h.text(object.type);
    h.number(object.layers.mask);
    h.number(object.renderOrder);
    h.number(object.visible ? 1 : 0);
    h.number(object.position.x);
    h.number(object.position.y);
    h.number(object.position.z);
    h.number(object.quaternion.x);
    h.number(object.quaternion.y);
    h.number(object.quaternion.z);
    h.number(object.quaternion.w);
    h.number(object.scale.x);
    h.number(object.scale.y);
    h.number(object.scale.z);
    value(h, object.userData);
    const drawn = object as THREE.Mesh;
    if (drawn.geometry instanceof THREE.BufferGeometry) geometry(h, drawn.geometry);
    for (const material of [drawn.material ?? []].flat()) {
      h.text(material.type);
      value(h, material);
    }
  });
}

function hashMeta(h: Hasher, layer: Layer3D) {
  h.text(layer.key);
  const targets = layer.targets;
  h.number(targets ? targets.length : -1);
  if (targets) {
    for (const target of targets) {
      h.text(target.key);
      h.number(target.elementId);
      h.number(target.subject ? 1 : 0);
    }
  }
  const findings = layer.findings;
  h.number(findings ? findings.length : -1);
  if (findings) {
    for (const finding of findings) h.text(finding);
  }
  h.text(layer.damage?.instance.key ?? "");
  h.number(layer.frame ? 1 : 0);
}

/** Cheap metadata-only signature: lets reconciliation reject or fast-match without building a Group. */
export function layerMetaSignature(layer: Layer3D): string {
  const h = hasher();
  hashMeta(h, layer);
  return h.done();
}

/** Damage layers draw only a raycast proxy of `(meshes, instance)`. When the source matches, the
 * built Group is guaranteed identical without allocating a temporary Group or copying vertices. */
export function sameDamageLayer(a: Layer3D, b: Layer3D): boolean {
  const da = a.damage;
  const db = b.damage;
  if (!da || !db) return false;
  if (da.meshes !== db.meshes || da.born !== db.born) return false;
  const ia = da.instance;
  const ib = db.instance;
  return (
    ia === ib ||
    (ia.key === ib.key &&
      ia.firstVertex === ib.firstVertex &&
      ia.vertexCount === ib.vertexCount &&
      ia.primitive === ib.primitive)
  );
}

/** Everything observable about a layer: its drawing, its issue targets, and what it marks. */
export function layerSignature(layer: Layer3D, built: THREE.Object3D): string {
  const h = hasher();
  hashMeta(h, layer);
  drawing(h, built);
  return h.done();
}
