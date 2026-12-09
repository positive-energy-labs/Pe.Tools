import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { mkdir, open, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Context, Effect, Layer, Schema } from "effect";
import { canonicalJsonBytes, isSha256Hex, sha256Hex, type PortableCasObject } from "./canonical.ts";

export class CasError extends Schema.TaggedError<CasError>()("CasError", {
  operation: Schema.String,
  sha256: Schema.NullOr(Schema.String),
  code: Schema.String,
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export interface CasPutResult {
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly path: string;
  readonly existed: boolean;
}

export interface CasReadOptions {
  /** Recompute SHA-256 on read and fail with `CAS_HASH_MISMATCH` on corruption. Default `true`. */
  readonly verify?: boolean;
}

export interface CasPutOptions {
  /** Fsync the temp file before rename. Default `true` (authority blobs); `false` matches `cache.db` `synchronous=NORMAL`. */
  readonly sync?: boolean;
}

export interface CasBlobStat {
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly path: string;
}

/**
 * Transport-agnostic local content-addressed blob store (`blobs/sha256/<aa>/<sha>`).
 * Atomic temp-file-then-rename publication, idempotent deduplication, and SHA-256 verification.
 */
export interface CasStore {
  readonly rootDir: string;
  readonly pathOf: (sha256: string) => string;
  readonly has: (sha256: string) => boolean;
  readonly stat: (sha256: string) => CasBlobStat | null;
  readonly putBytes: (bytes: Uint8Array) => CasPutResult;
  readonly putBytesAsync: (bytes: Uint8Array, options?: CasPutOptions) => Promise<CasPutResult>;
  readonly putJson: (value: unknown) => CasPutResult;
  readonly putPortable: <T extends PortableCasObject>(object: T) => CasPutResult;
  readonly getBytes: (sha256: string, options?: CasReadOptions) => Buffer | null;
  readonly getJson: <T = unknown>(sha256: string, options?: CasReadOptions) => T | null;
}

const isMissing = (error: unknown): boolean =>
  typeof error === "object" &&
  error !== null &&
  "code" in error &&
  ((error as { code?: unknown }).code === "ENOENT" ||
    (error as { code?: unknown }).code === "ENOTDIR");

const assertSha256 = (operation: string, sha256: string): void => {
  if (!isSha256Hex(sha256)) {
    throw new CasError({
      operation,
      sha256,
      code: "CAS_INVALID_SHA256",
      message: `Invalid SHA-256 blob key "${sha256}".`,
    });
  }
};

/** Create a local SHA-256 content-addressed store rooted at `<rootDir>/blobs/sha256/<aa>/<sha>`. */
export function createCasStore(rootDir: string): CasStore {
  const blobsRoot = join(rootDir, "blobs", "sha256");
  const createdDirs = new Set<string>();

  const pathOf = (sha256: string): string => {
    assertSha256("pathOf", sha256);
    return join(blobsRoot, sha256.slice(0, 2), sha256);
  };

  const statBlob = (sha256: string): CasBlobStat | null => {
    const path = pathOf(sha256);
    try {
      const info = statSync(path);
      if (!info.isFile()) return null;
      return { sha256, sizeBytes: info.size, path };
    } catch (error) {
      if (isMissing(error)) return null;
      throw new CasError({
        operation: "stat",
        sha256,
        code: "CAS_IO_ERROR",
        message: `Failed to stat CAS blob ${sha256}.`,
        cause: error,
      });
    }
  };

  const has = (sha256: string): boolean => {
    if (!isSha256Hex(sha256)) return false;
    return existsSync(join(blobsRoot, sha256.slice(0, 2), sha256));
  };

  const isExpectedSizeSync = (sha256: string, expectedBytes: number): boolean => {
    const existing = statBlob(sha256);
    return existing !== null && existing.sizeBytes === expectedBytes;
  };

  const isIntactBlobAsync = async (
    target: string,
    sha256: string,
    expectedBytes: number,
  ): Promise<boolean> => {
    try {
      const info = await stat(target);
      if (!info.isFile() || info.size !== expectedBytes) return false;
      return sha256Hex(await readFile(target)) === sha256;
    } catch (error) {
      if (isMissing(error)) return false;
      throw new CasError({
        operation: "stat",
        sha256,
        code: "CAS_IO_ERROR",
        message: `Failed to verify existing CAS blob ${sha256}.`,
        cause: error,
      });
    }
  };

  const putBytes = (bytes: Uint8Array): CasPutResult => {
    const sha256 = sha256Hex(bytes);
    const target = pathOf(sha256);
    // Require exact byte length on sync dedup so 0-byte/truncated blobs heal atomically while
    // same-length tampered authority captures stay inspectable by callers (kept-captures.ts).
    if (isExpectedSizeSync(sha256, bytes.byteLength)) {
      return { sha256, sizeBytes: bytes.byteLength, path: target, existed: true };
    }

    const dir = dirname(target);
    const tempPath = join(dir, `.${sha256}.${randomUUID()}.tmp`);
    try {
      mkdirSync(dir, { recursive: true });
      const fd = openSync(tempPath, "wx", 0o644);
      try {
        let offset = 0;
        while (offset < bytes.byteLength) {
          offset += writeSync(fd, bytes, offset, bytes.byteLength - offset);
        }
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      try {
        renameSync(tempPath, target);
      } catch (error) {
        if (isExpectedSizeSync(sha256, bytes.byteLength)) {
          return { sha256, sizeBytes: bytes.byteLength, path: target, existed: true };
        }
        throw error;
      }
      return { sha256, sizeBytes: bytes.byteLength, path: target, existed: false };
    } catch (error) {
      if (error instanceof CasError) throw error;
      throw new CasError({
        operation: "putBytes",
        sha256,
        code: "CAS_IO_ERROR",
        message: `Failed to write CAS blob ${sha256}.`,
        cause: error,
      });
    } finally {
      try {
        unlinkSync(tempPath);
      } catch {
        // Temp file already renamed or never created.
      }
    }
  };

  const putBytesAsync = async (
    bytes: Uint8Array,
    options?: CasPutOptions,
  ): Promise<CasPutResult> => {
    const sha256 = sha256Hex(bytes);
    const target = pathOf(sha256);
    if (await isIntactBlobAsync(target, sha256, bytes.byteLength)) {
      return { sha256, sizeBytes: bytes.byteLength, path: target, existed: true };
    }

    const dir = dirname(target);
    const tempPath = join(dir, `.${sha256}.${randomUUID()}.tmp`);
    try {
      if (!createdDirs.has(dir)) {
        await mkdir(dir, { recursive: true });
        createdDirs.add(dir);
      }
      if (options?.sync === false) {
        await writeFile(tempPath, bytes, { flag: "wx", mode: 0o644 });
      } else {
        const handle = await open(tempPath, "wx", 0o644);
        try {
          await handle.writeFile(bytes);
          await handle.datasync();
        } finally {
          await handle.close();
        }
      }
      try {
        await rename(tempPath, target);
      } catch (error) {
        if (await isIntactBlobAsync(target, sha256, bytes.byteLength)) {
          return { sha256, sizeBytes: bytes.byteLength, path: target, existed: true };
        }
        throw error;
      }
      return { sha256, sizeBytes: bytes.byteLength, path: target, existed: false };
    } catch (error) {
      if (error instanceof CasError) throw error;
      throw new CasError({
        operation: "putBytesAsync",
        sha256,
        code: "CAS_IO_ERROR",
        message: `Failed to write CAS blob ${sha256}.`,
        cause: error,
      });
    } finally {
      await unlink(tempPath).catch(() => {});
    }
  };

  const putJson = (value: unknown): CasPutResult => putBytes(canonicalJsonBytes(value));

  const putPortable = <T extends PortableCasObject>(object: T): CasPutResult => putJson(object);

  const getBytes = (sha256: string, options?: CasReadOptions): Buffer | null => {
    const target = pathOf(sha256);
    let data: Buffer;
    try {
      data = readFileSync(target);
    } catch (error) {
      if (isMissing(error)) return null;
      throw new CasError({
        operation: "getBytes",
        sha256,
        code: "CAS_IO_ERROR",
        message: `Failed to read CAS blob ${sha256}.`,
        cause: error,
      });
    }

    if (options?.verify !== false) {
      const actual = sha256Hex(data);
      if (actual !== sha256) {
        throw new CasError({
          operation: "getBytes:verify",
          sha256,
          code: "CAS_HASH_MISMATCH",
          message: `CAS blob ${sha256} failed integrity check (actual ${actual}).`,
        });
      }
    }
    return data;
  };

  const getJson = <T = unknown>(sha256: string, options?: CasReadOptions): T | null => {
    const data = getBytes(sha256, options);
    if (data === null) return null;
    try {
      return JSON.parse(data.toString("utf8")) as T;
    } catch (error) {
      throw new CasError({
        operation: "getJson",
        sha256,
        code: "CAS_JSON_DECODE",
        message: `CAS blob ${sha256} is not valid JSON.`,
        cause: error,
      });
    }
  };

  return {
    rootDir,
    pathOf,
    has,
    stat: statBlob,
    putBytes,
    putBytesAsync,
    putJson,
    putPortable,
    getBytes,
    getJson,
  };
}

/** Effect service tag for the immutable SHA-256 CAS store. */
export class CasStoreService extends Context.Service<CasStoreService, CasStore>()(
  "pe/CasStoreService",
) {
  static readonly layer = (rootDir: string) =>
    Layer.sync(CasStoreService, () => createCasStore(rootDir));
}

export const casEffect = <A>(operation: string, fn: () => A): Effect.Effect<A, CasError> =>
  Effect.try({
    try: fn,
    catch: (error) =>
      error instanceof CasError
        ? error
        : new CasError({
            operation,
            sha256: null,
            code: "CAS_ERROR",
            message: error instanceof Error ? error.message : String(error),
            cause: error,
          }),
  });
