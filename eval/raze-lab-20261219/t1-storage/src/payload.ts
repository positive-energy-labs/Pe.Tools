/**
 * Payloads shaped like the real ones.
 *
 * Geometry is one `PESG` v1 chunk per element version, byte-laid-out exactly as
 * `Pe.Space/GeometryChunkCodec.cs` writes it at Float32 (the precision the Revit producer uses):
 * magic, u16 version, precision, reserved, i32 rows, i32 triangles, one row (i64 element id,
 * length-prefixed UTF-8 unique id and category, kind, height role, six f64 bounds, i32 triangle
 * count, nullable layer, extrusion flag), then 36 bytes per triangle. The meshes themselves are
 * synthetic tessellations sized per MEP category; they are triangle soup with shared vertices
 * repeated, as Revit's is, which is what decides how well they compress.
 *
 * Duct snapshots are the repo's real fixtures, read from the checkout.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { canon, prng, sha256, uuidOf } from "./canon.ts";
import type { Aabb } from "./model.ts";

export interface Element {
  elementId: number;
  uniqueId: string;
  category: string;
  versionGuid: string;
  center: [number, number, number];
  length: number;
  radius: number;
  tris: number;
  box: Aabb;
}

const CATEGORIES: { cat: string; weight: number; tris: [number, number]; len: [number, number]; rad: [number, number] }[] = [
  { cat: "Ducts", weight: 30, tris: [12, 96], len: [4, 20], rad: [0.4, 1.2] },
  { cat: "Duct Fittings", weight: 18, tris: [120, 900], len: [1, 3], rad: [0.4, 1.2] },
  { cat: "Pipes", weight: 20, tris: [64, 128], len: [4, 20], rad: [0.04, 0.3] },
  { cat: "Pipe Fittings", weight: 14, tris: [300, 1800], len: [0.3, 1], rad: [0.05, 0.35] },
  { cat: "Mechanical Equipment", weight: 3, tris: [3000, 30000], len: [3, 8], rad: [1, 3] },
  { cat: "Air Terminals", weight: 6, tris: [400, 2400], len: [1, 2], rad: [0.5, 1] },
  { cat: "Duct Accessories", weight: 3, tris: [300, 1500], len: [0.5, 2], rad: [0.4, 1] },
  { cat: "Structural Framing", weight: 4, tris: [28, 300], len: [8, 30], rad: [0.3, 0.8] },
  { cat: "Walls", weight: 2, tris: [12, 400], len: [8, 40], rad: [0.3, 0.5] },
];
const TOTAL_WEIGHT = CATEGORIES.reduce((n, c) => n + c.weight, 0);

/** Chadds Ford's own neighbourhood of the model, in feet. */
export const ORIGIN: [number, number, number] = [230, 570, -14];
export const REGION = { x: 120, y: 60, z: 14 };

function makeElement(rand: () => number, elementId: number): Element {
  let pick = rand() * TOTAL_WEIGHT;
  const c = CATEGORIES.find((k) => (pick -= k.weight) < 0) ?? CATEGORIES[0]!;
  const between = ([a, b]: [number, number]) => a + rand() * (b - a);
  const tris = Math.round(Math.exp(Math.log(c.tris[0]) + rand() * (Math.log(c.tris[1]) - Math.log(c.tris[0]))));
  const center: [number, number, number] = [ORIGIN[0] + rand() * REGION.x, ORIGIN[1] + rand() * REGION.y, ORIGIN[2] + rand() * REGION.z];
  const length = between(c.len);
  const radius = between(c.rad);
  const uuid = uuidOf(rand);
  const half = Math.max(length / 2, radius);
  return {
    elementId,
    uniqueId: `${uuid}-${elementId.toString(16).padStart(8, "0")}`,
    category: c.cat,
    versionGuid: uuidOf(rand),
    center,
    length,
    radius,
    tris,
    box: [center[0] - half, center[1] - half, center[2] - half, center[0] + half, center[1] + half, center[2] + half],
  };
}

export function buildModel(seed: string, count: number): Element[] {
  const rand = prng(`model:${seed}`);
  return Array.from({ length: count }, (_, i) => makeElement(rand, 6_000_000 + i * 37));
}

/** A later model state: some elements re-versioned (new geometry), a few removed, a few added. */
export function evolveModel(model: Element[], seed: string, changed: number, removed: number, added: number): Element[] {
  const rand = prng(`evolve:${seed}`);
  const out: Element[] = [];
  for (const e of model) {
    const r = rand();
    if (r < removed) continue;
    out.push(r < removed + changed ? { ...e, versionGuid: uuidOf(rand), radius: e.radius * (0.9 + rand() * 0.2) } : e);
  }
  const top = Math.max(...model.map((e) => e.elementId));
  for (let i = 0; i < Math.round(model.length * added); i++) out.push(makeElement(rand, top + 37 * (i + 1)));
  return out;
}

/**
 * How redundant the triangle soup is. No real PESG capture exists on this Linux host to
 * calibrate against, so the harness brackets it: "soup" repeats every shared vertex exactly
 * (an idealised grid, the most compressible a mesh can be), "noise" gives every emitted vertex
 * its own low bits (nothing repeats, the least compressible).
 */
export const meshSettings: { style: "soup" | "noise" } = { style: "soup" };

const chunkCache = new Map<string, { bytes: Buffer; sha: string }>();

/** The element's PESG v1 chunk. Deterministic in (uniqueId, versionGuid), as the real producer must be. */
export function chunkOf(e: Element): { bytes: Buffer; sha: string } {
  const key = `${meshSettings.style}|${e.uniqueId}|${e.versionGuid}`;
  const hit = chunkCache.get(key);
  if (hit) return hit;
  const rand = prng(`mesh:${key}`);
  const nv = Math.min(64, Math.max(4, Math.round(Math.sqrt(e.tris / 4))));
  const nu = Math.max(1, Math.round(e.tris / (2 * nv)));
  const tris = 2 * nu * nv;
  // A random orthonormal frame: the element's own axis and two normals.
  const d = [rand() - 0.5, rand() - 0.5, (rand() - 0.5) * 0.3];
  const dl = Math.hypot(d[0]!, d[1]!, d[2]!);
  const ax = d.map((v) => v / dl);
  const up = Math.abs(ax[2]!) < 0.9 ? [0, 0, 1] : [1, 0, 0];
  const u = [ax[1]! * up[2]! - ax[2]! * up[1]!, ax[2]! * up[0]! - ax[0]! * up[2]!, ax[0]! * up[1]! - ax[1]! * up[0]!];
  const ul = Math.hypot(u[0]!, u[1]!, u[2]!);
  for (let i = 0; i < 3; i++) u[i]! /= ul;
  const w = [ax[1]! * u[2]! - ax[2]! * u[1]!, ax[2]! * u[0]! - ax[0]! * u[2]!, ax[0]! * u[1]! - ax[1]! * u[0]!];
  const phase = rand() * 6.283;
  const bump = 0.02 + rand() * 0.2;
  const grid = new Float64Array((nu + 1) * nv * 3);
  for (let i = 0; i <= nu; i++)
    for (let j = 0; j < nv; j++) {
      const th = (2 * Math.PI * j) / nv;
      const r = e.radius * (1 + bump * Math.sin(3 * th + i * 0.7 + phase));
      const t = e.length * (i / nu - 0.5);
      const o = (i * nv + j) * 3;
      for (let k = 0; k < 3; k++) grid[o + k] = e.center[k]! + ax[k]! * t + (u[k]! * Math.cos(th) + w[k]! * Math.sin(th)) * r;
    }
  const soup = new Float32Array(tris * 9);
  let n = 0;
  const put = (i: number, j: number) => {
    const o = (i * nv + (j % nv)) * 3;
    const j0 = meshSettings.style === "noise" ? 1e-3 : 0;
    soup[n++] = grid[o]! + j0 * rand();
    soup[n++] = grid[o + 1]! + j0 * rand();
    soup[n++] = grid[o + 2]! + j0 * rand();
  };
  for (let i = 0; i < nu; i++)
    for (let j = 0; j < nv; j++) {
      put(i, j), put(i + 1, j), put(i + 1, j + 1);
      put(i, j), put(i + 1, j + 1), put(i, j + 1);
    }
  const box = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
  for (let k = 0; k < soup.length; k += 3)
    for (let a = 0; a < 3; a++) {
      box[a] = Math.min(box[a]!, soup[k + a]!);
      box[a + 3] = Math.max(box[a + 3]!, soup[k + a]!);
    }
  const uid = Buffer.from(e.uniqueId, "utf8");
  const cat = Buffer.from(e.category, "utf8");
  const head = Buffer.alloc(16 + 8 + 4 + uid.length + 4 + cat.length + 2 + 48 + 4 + 4 + 1);
  let at = 0;
  at += head.write("PESG", at, "ascii");
  at = head.writeUInt16LE(1, at);
  at = head.writeUInt8(1, at); // Float32
  at = head.writeUInt8(0, at);
  at = head.writeInt32LE(1, at);
  at = head.writeInt32LE(tris, at);
  at = head.writeBigInt64LE(BigInt(e.elementId), at);
  at = head.writeInt32LE(uid.length, at);
  at += uid.copy(head, at);
  at = head.writeInt32LE(cat.length, at);
  at += cat.copy(head, at);
  at = head.writeUInt8(0, at); // PrimKind
  at = head.writeUInt8(0, at); // HeightRole
  for (const v of box) at = head.writeDoubleLE(v, at);
  at = head.writeInt32LE(tris, at);
  at = head.writeInt32LE(-1, at); // null layer
  head.writeUInt8(0, at); // no extrusion
  const bytes = Buffer.concat([head, Buffer.from(soup.buffer, soup.byteOffset, soup.byteLength)]);
  const made = { bytes, sha: sha256(bytes) };
  chunkCache.set(key, made);
  return made;
}

const intersects = (a: Aabb, b: Aabb) => a[0] <= b[3] && a[3] >= b[0] && a[1] <= b[4] && a[4] >= b[1] && a[2] <= b[5] && a[5] >= b[2];

export interface Capture {
  modelState: string;
  searches: { boxes: Aabb[]; detail: string }[];
  coverage: { placement: string; subjectUniqueId: string | null; reason: string; count: number; box: Aabb | null }[];
  sources: { placement: string; availability: "loaded" | "unloaded"; toHost: number[]; sourceVersion: string | null }[];
  chunks: { sha256: string; sizeBytes: number; uniqueId: string; versionGuid: string; representation: "native-mesh"; bytes: Buffer }[];
  scene: Buffer;
}

/**
 * What a Space capture of `box` records. `defer` leaves that many heavy elements unread (a
 * triangle budget stop), which is a counted coverage gap, never silence.
 */
export function capture(model: Element[], box: Aabb, opts: { defer?: number; unreadLink?: boolean; modelVersion: string }): Capture {
  const inBox = model.filter((e) => intersects(e.box, box)).sort((a, b) => a.elementId - b.elementId);
  const heavy = [...inBox].sort((a, b) => b.tris - a.tris).slice(0, opts.defer ?? 0);
  const deferred = new Set(heavy.map((e) => e.uniqueId));
  const read = inBox.filter((e) => !deferred.has(e.uniqueId));
  const chunks = read.map((e) => {
    const c = chunkOf(e);
    return { sha256: c.sha, sizeBytes: c.bytes.byteLength, uniqueId: e.uniqueId, versionGuid: e.versionGuid, representation: "native-mesh" as const, bytes: c.bytes };
  });
  const coverage: Capture["coverage"] = [];
  if (heavy.length) {
    const b = heavy.reduce<number[]>((acc, e) => [0, 1, 2].map((k) => Math.min(acc[k]!, e.box[k]!)).concat([3, 4, 5].map((k) => Math.max(acc[k]!, e.box[k]!))), [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity]);
    coverage.push({ placement: "host", subjectUniqueId: null, reason: "deferred", count: heavy.length, box: b as unknown as Aabb });
  }
  if (opts.unreadLink) coverage.push({ placement: "link:STRUCT", subjectUniqueId: null, reason: "source-unread", count: 1, box: null });
  // A PSC1-shaped picture: magic, header length, JSON header naming what it draws, then bounds.
  const header = Buffer.from(JSON.stringify({ evidence: { modelState: opts.modelVersion }, elements: read.map((e) => ({ focus: false, handle: { uniqueId: e.uniqueId } })) }));
  const bounds = Buffer.alloc(read.length * 24);
  read.forEach((e, i) => e.box.forEach((v, k) => bounds.writeFloatLE(v, i * 24 + k * 4)));
  const pre = Buffer.alloc(8);
  pre.writeUInt32LE(0x31435350, 0);
  pre.writeUInt32LE(header.length, 4);
  return {
    modelState: sha256(read.map((e) => `${e.uniqueId}:${e.versionGuid}`).join("\n") + `|deferred:${[...deferred].sort().join(",")}`),
    searches: [{ boxes: [box], detail: "mesh" }],
    coverage,
    sources: [
      { placement: "host", availability: "loaded", toHost: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0], sourceVersion: opts.modelVersion },
      ...(opts.unreadLink ? [{ placement: "link:STRUCT", availability: "unloaded" as const, toHost: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0], sourceVersion: null }] : []),
    ],
    chunks,
    scene: Buffer.concat([pre, header, bounds]),
  };
}

export function repoRoot(): string {
  let d = path.dirname(new URL(import.meta.url).pathname);
  while (!fs.existsSync(path.join(d, "Pe.Tools.slnx"))) {
    const up = path.dirname(d);
    if (up === d) throw new Error("not inside the Pe.Tools checkout");
    d = up;
  }
  return d;
}

/** The real duct fixtures. `raw` is the file as captured; `content` has the session facts lifted out. */
export function ductSnapshots(): { role: string; raw: Buffer; content: Buffer; session: Record<string, unknown> }[] {
  const root = repoRoot();
  return [
    { role: "ducts-fc4-extension", file: "ts/products/ducts/domain/src/fans/calc/fixtures/chadds-fc4-extension.json" },
    { role: "ducts-system-walk", file: "ts/products/ducts/domain/src/fans/calc/fixtures/muas-real.json" },
    { role: "ducts-four-fan-walk", file: "ts/packages/host-contracts/src/fixtures/k2-four-fan-walk.json" },
  ].map(({ role, file }) => {
    const raw = fs.readFileSync(path.join(root, file));
    const json = JSON.parse(raw.toString());
    const session: Record<string, unknown> = {};
    if (json.document && typeof json.document === "object")
      for (const k of ["readAt", "elapsedMs"])
        if (k in json.document) {
          session[k] = json.document[k];
          delete json.document[k];
        }
    return { role, raw, content: Buffer.from(canon(json)), session };
  });
}

/** The same capture as a later opening would write it: only the session stamp differs. */
export function restamp(raw: Buffer, n: number): Buffer {
  const text = raw.toString();
  const stamped = text.replace(/"readAt":\s*"[^"]*"/, `"readAt":"2026-12-${String(14 + n).padStart(2, "0")}T0${n}:1${n}:2${n}.${String(100 + n * 137)}000-05:00"`).replace(/"elapsedMs":\s*\d+/, `"elapsedMs":${6000 + n * 713}`);
  return Buffer.from(stamped);
}
