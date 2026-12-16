/**
 * Shared Space replay fixtures: the real built `Pe.Space.Runner` binary path and a deterministic
 * `PESG` v1 chunk encoder byte-identical to `Pe.Space.SpaceGeometryChunkCodec.Encode` (the runner
 * decodes every chunk with `TryDecodeVerified`, so a drift here fails replay, not silently passes).
 */
import type { SpaceRunnerChunk } from "@pe/host-core";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";

export const REPO_ROOT = resolve(import.meta.dirname, "../../../..");
export const RUNNER_BINARY = join(
  REPO_ROOT,
  "dotnet",
  "Pe.Space.Runner",
  "bin",
  "Release",
  "net8.0",
  process.platform === "win32" ? "Pe.Space.Runner.exe" : "Pe.Space.Runner",
);

export const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
// 90-degree rotation around Z (+X -> +Y, +Y -> -X, +Z -> +Z) translated to (24, 14, 0), det = +1.
export const ROTATED_LINK = [0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1, 0, 24, 14, 0, 1];
// Mirror across X (-X, +Y, +Z) translated to (16, 0, 0), det = -1 (reflected placement).
export const REFLECTED_LINK = [-1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 16, 0, 0, 1];

export interface Aabb {
  readonly minX: number;
  readonly minY: number;
  readonly minZ: number;
  readonly maxX: number;
  readonly maxY: number;
  readonly maxZ: number;
}

export function boxCorners(b: Aabb): number[] {
  return [
    b.minX,
    b.minY,
    b.minZ,
    b.minX,
    b.minY,
    b.maxZ,
    b.minX,
    b.maxY,
    b.minZ,
    b.minX,
    b.maxY,
    b.maxZ,
    b.maxX,
    b.minY,
    b.minZ,
    b.maxX,
    b.minY,
    b.maxZ,
    b.maxX,
    b.maxY,
    b.minZ,
    b.maxX,
    b.maxY,
    b.maxZ,
  ];
}

function boxTriangles(b: Aabb): Array<readonly [number, number, number]> {
  const c: Array<readonly [number, number, number]> = [
    [b.minX, b.minY, b.minZ],
    [b.maxX, b.minY, b.minZ],
    [b.maxX, b.maxY, b.minZ],
    [b.minX, b.maxY, b.minZ],
    [b.minX, b.minY, b.maxZ],
    [b.maxX, b.minY, b.maxZ],
    [b.maxX, b.maxY, b.maxZ],
    [b.minX, b.maxY, b.maxZ],
  ];
  const verts: Array<readonly [number, number, number]> = [];
  const quad = (i0: number, i1: number, i2: number, i3: number) => {
    verts.push(c[i0]!, c[i1]!, c[i2]!, c[i0]!, c[i2]!, c[i3]!);
  };
  quad(0, 1, 5, 4);
  quad(1, 2, 6, 5);
  quad(2, 3, 7, 6);
  quad(3, 0, 4, 7);
  quad(0, 3, 2, 1);
  quad(4, 5, 6, 7);
  return verts;
}

/** Deterministic PESG v1 binary encoder matching `Pe.Space.SpaceGeometryChunkCodec`. */
export function encodeSolidBoxChunk(opts: {
  readonly docKey: string;
  readonly elementId: number;
  readonly uniqueId: string;
  readonly category: string;
  readonly box: Aabb;
}) {
  const verts = boxTriangles(opts.box);
  const triCount = verts.length / 3;
  const uidBytes = Buffer.from(opts.uniqueId, "utf8");
  const catBytes = Buffer.from(opts.category, "utf8");

  const rowSize =
    8 + // elementId
    4 +
    uidBytes.byteLength +
    4 +
    catBytes.byteLength +
    1 + // PrimKind.Solid = 0
    1 + // HeightRole.None = 0
    48 + // 6 * float64 box
    4 + // row.Triangles
    4 + // nullable layer = -1
    1; // hasExtrusion = 0
  const totalBytes = 16 + rowSize + triCount * 72;
  const buf = Buffer.alloc(totalBytes);
  let off = 0;

  buf.write("PESG", off, 4, "ascii");
  off += 4;
  buf.writeUInt16LE(1, off);
  off += 2;
  buf.writeUInt8(0, off); // Float64
  off += 1;
  buf.writeUInt8(0, off); // reserved
  off += 1;
  buf.writeInt32LE(1, off); // rowCount
  off += 4;
  buf.writeInt32LE(triCount, off);
  off += 4;

  buf.writeBigInt64LE(BigInt(opts.elementId), off);
  off += 8;
  buf.writeInt32LE(uidBytes.byteLength, off);
  off += 4;
  uidBytes.copy(buf, off);
  off += uidBytes.byteLength;
  buf.writeInt32LE(catBytes.byteLength, off);
  off += 4;
  catBytes.copy(buf, off);
  off += catBytes.byteLength;
  buf.writeUInt8(0, off); // PrimKind.Solid
  off += 1;
  buf.writeUInt8(0, off); // HeightRole.None
  off += 1;
  for (const v of [
    opts.box.minX,
    opts.box.minY,
    opts.box.minZ,
    opts.box.maxX,
    opts.box.maxY,
    opts.box.maxZ,
  ]) {
    buf.writeDoubleLE(v, off);
    off += 8;
  }
  buf.writeInt32LE(triCount, off);
  off += 4;
  buf.writeInt32LE(-1, off); // layer = null
  off += 4;
  buf.writeUInt8(0, off); // hasExtrusion = 0
  off += 1;

  for (const [x, y, z] of verts) {
    buf.writeDoubleLE(x, off);
    off += 8;
    buf.writeDoubleLE(y, off);
    off += 8;
    buf.writeDoubleLE(z, off);
    off += 8;
  }

  const sha256 = createHash("sha256").update(buf).digest("hex");
  return {
    chunk: {
      sha256,
      bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
    } satisfies SpaceRunnerChunk,
    ref: {
      sha256,
      byteLength: buf.byteLength,
      key: {
        sourceDocumentKey: opts.docKey,
        uniqueId: opts.uniqueId,
        versionGuid: `ver-${opts.uniqueId}`,
        representation: "native-mesh",
      },
      category: opts.category,
      precision: "float64",
      rowCount: 1,
      triangleCount: triCount,
      hasCurves: false,
      formatVersion: 1,
    },
  };
}
