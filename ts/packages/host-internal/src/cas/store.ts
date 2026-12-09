import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { link, mkdir, open, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Context, Effect, Layer, Schema } from "effect";
import { canonicalJsonBytes, isSha256Hex, sha256Hex, type PortableCasObject } from "./canonical.ts";

/**
 * Age threshold (15 minutes) above which orphaned temp files under `<store>/tmp/` are swept when
 * opening a CAS store. Exceeds any plausible single blob write while reclaiming SIGKILL/ENOSPC
 * debris on subsequent opens.
 */
export const CAS_STALE_TEMP_MAX_AGE_MS = 15 * 60 * 1000;

const MAX_PUBLISH_ATTEMPTS = 4;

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
  /** Present when a corrupt blob at this address was quarantined before publishing verified bytes. */
  readonly quarantinedPath?: string;
}

export interface CasReadOptions {
  /** Recompute SHA-256 on read and fail with `CAS_HASH_MISMATCH` on corruption. Default `true`. */
  readonly verify?: boolean;
}

export interface CasPutOptions {
  /**
   * Fsync the temp file before publish and the parent directory after publish. Default `true`
   * (authority blobs); `false` skips syncing on first publish (matching `cache.db`
   * `synchronous=NORMAL`), while heals of corrupt blobs and durable dedup hits always sync.
   */
  readonly sync?: boolean;
}

export interface CasBlobStat {
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly path: string;
}

/**
 * Transport-agnostic local content-addressed blob store (`blobs/sha256/<aa>/<sha>`).
 * Immutable verified blobs published via link-if-absent from `<store>/tmp/`, forensic quarantine
 * on heal under `<store>/quarantine/`, stateless durability on durable dedup hits, and SHA-256
 * verification on read.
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

const isExists = (error: unknown): boolean =>
  typeof error === "object" &&
  error !== null &&
  "code" in error &&
  (error as { code?: unknown }).code === "EEXIST";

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

type BlobState = "missing" | "intact" | "corrupt";

// On win32, POSIX open(O_RDONLY | O_DIRECTORY) + fsync is unsupported (EISDIR/EACCES), and Node
// has no built-in Win32 FILE_FLAG_BACKUP_SEMANTICS + FlushFileBuffers directory handle API.
// NTFS journals directory metadata (link/rename) independently; owed if strict Windows power-loss
// directory-flush proof beyond NTFS journaling + temp-file fsync is required on windows-desk.
const fsyncParentDirSync = (dir: string): void => {
  if (process.platform === "win32") return;
  const dirFd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    fsyncSync(dirFd);
  } finally {
    closeSync(dirFd);
  }
};

const fsyncParentDirAsync = async (dir: string): Promise<void> => {
  if (process.platform === "win32") return;
  const dirHandle = await open(dir, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    await dirHandle.sync();
  } finally {
    await dirHandle.close();
  }
};

const fsyncFileSync = (filePath: string): void => {
  const fd = openSync(filePath, process.platform === "win32" ? "r+" : constants.O_RDONLY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
};

const fsyncFileAsync = async (filePath: string): Promise<void> => {
  const handle = await open(filePath, process.platform === "win32" ? "r+" : constants.O_RDONLY);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
};

const datasyncFileAsync = async (filePath: string): Promise<void> => {
  const handle = await open(filePath, process.platform === "win32" ? "r+" : constants.O_RDONLY);
  try {
    await handle.datasync();
  } finally {
    await handle.close();
  }
};

const syncExistingDurableSync = (target: string, dir: string): void => {
  fsyncFileSync(target);
  fsyncParentDirSync(dir);
};

const syncExistingDurableAsync = async (target: string, dir: string): Promise<void> => {
  await fsyncFileAsync(target);
  await fsyncParentDirAsync(dir);
};

const sweepStaleTemps = (tmpDir: string): void => {
  let entries: string[];
  try {
    entries = readdirSync(tmpDir);
  } catch {
    return;
  }
  const cutoffMs = Date.now() - CAS_STALE_TEMP_MAX_AGE_MS;
  for (const name of entries) {
    if (!name.endsWith(".tmp")) continue;
    const entryPath = join(tmpDir, name);
    try {
      const info = statSync(entryPath);
      if (info.isFile() && info.mtimeMs < cutoffMs) {
        unlinkSync(entryPath);
      }
    } catch {
      // Another opener or writer may have already removed the temp file.
    }
  }
};

/** Create a local SHA-256 content-addressed store rooted at `<rootDir>/blobs/sha256/<aa>/<sha>`. */
export function createCasStore(rootDir: string): CasStore {
  const blobsRoot = join(rootDir, "blobs", "sha256");
  const tmpDir = join(rootDir, "tmp");
  const quarantineDir = join(rootDir, "quarantine");

  sweepStaleTemps(tmpDir);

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

  const inspectBlobSync = (target: string, sha256: string, expectedBytes: number): BlobState => {
    try {
      const info = statSync(target);
      if (!info.isFile() || info.size !== expectedBytes) return "corrupt";
      const bytes = readFileSync(target);
      return sha256Hex(bytes) === sha256 ? "intact" : "corrupt";
    } catch (error) {
      if (isMissing(error)) return "missing";
      throw new CasError({
        operation: "stat",
        sha256,
        code: "CAS_IO_ERROR",
        message: `Failed to verify existing CAS blob ${sha256}.`,
        cause: error,
      });
    }
  };

  const inspectBlobAsync = async (
    target: string,
    sha256: string,
    expectedBytes: number,
  ): Promise<BlobState> => {
    try {
      const info = await stat(target);
      if (!info.isFile() || info.size !== expectedBytes) return "corrupt";
      const bytes = await readFile(target);
      return sha256Hex(bytes) === sha256 ? "intact" : "corrupt";
    } catch (error) {
      if (isMissing(error)) return "missing";
      throw new CasError({
        operation: "stat",
        sha256,
        code: "CAS_IO_ERROR",
        message: `Failed to verify existing CAS blob ${sha256}.`,
        cause: error,
      });
    }
  };

  const quarantineTargetSync = (target: string, sha256: string): string | undefined => {
    mkdirSync(quarantineDir, { recursive: true });
    const destination = join(quarantineDir, `${sha256}.${Date.now()}.${randomUUID()}`);
    try {
      renameSync(target, destination);
      return destination;
    } catch (error) {
      if (isMissing(error)) return undefined;
      throw error;
    }
  };

  const quarantineTargetAsync = async (
    target: string,
    sha256: string,
  ): Promise<string | undefined> => {
    await mkdir(quarantineDir, { recursive: true });
    const destination = join(quarantineDir, `${sha256}.${Date.now()}.${randomUUID()}`);
    try {
      await rename(target, destination);
      return destination;
    } catch (error) {
      if (isMissing(error)) return undefined;
      throw error;
    }
  };

  const putBytes = (bytes: Uint8Array): CasPutResult => {
    // Copy caller bytes before hashing so mutations (including SharedArrayBuffer) cannot
    // publish bytes whose content disagrees with the computed address.
    const snapshot = new Uint8Array(bytes);
    const sha256 = sha256Hex(snapshot);
    const target = pathOf(sha256);
    const dir = dirname(target);
    const tempPath = join(tmpDir, `${sha256}.${randomUUID()}.tmp`);
    let tempPhaseEntered = false;

    try {
      const initial = inspectBlobSync(target, sha256, snapshot.byteLength);
      if (initial === "intact") {
        syncExistingDurableSync(target, dir);
        return { sha256, sizeBytes: snapshot.byteLength, path: target, existed: true };
      }

      mkdirSync(tmpDir, { recursive: true });
      mkdirSync(dir, { recursive: true });
      tempPhaseEntered = true;
      const fd = openSync(tempPath, "wx", 0o644);
      try {
        let offset = 0;
        while (offset < snapshot.byteLength) {
          offset += writeSync(fd, snapshot, offset, snapshot.byteLength - offset);
        }
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }

      let state: BlobState = initial;
      let quarantinedPath: string | undefined;

      for (let attempt = 0; attempt < MAX_PUBLISH_ATTEMPTS; attempt++) {
        if (state === "corrupt") {
          const moved = quarantineTargetSync(target, sha256);
          if (moved !== undefined) quarantinedPath = moved;
        }

        try {
          linkSync(tempPath, target);
          fsyncParentDirSync(dir);
          if (quarantinedPath !== undefined) fsyncParentDirSync(quarantineDir);
          return {
            sha256,
            sizeBytes: snapshot.byteLength,
            path: target,
            existed: false,
            ...(quarantinedPath !== undefined ? { quarantinedPath } : {}),
          };
        } catch (error) {
          if (!isExists(error)) throw error;
        }

        state = inspectBlobSync(target, sha256, snapshot.byteLength);
        if (state === "intact") {
          syncExistingDurableSync(target, dir);
          if (quarantinedPath !== undefined) fsyncParentDirSync(quarantineDir);
          return {
            sha256,
            sizeBytes: snapshot.byteLength,
            path: target,
            existed: true,
            ...(quarantinedPath !== undefined ? { quarantinedPath } : {}),
          };
        }
      }

      throw new CasError({
        operation: "putBytes",
        sha256,
        code: "CAS_IO_ERROR",
        message: `Failed to publish CAS blob ${sha256} after ${MAX_PUBLISH_ATTEMPTS} attempts.`,
      });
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
      if (tempPhaseEntered) {
        try {
          unlinkSync(tempPath);
        } catch {
          // Temp file already removed or never created before error.
        }
      }
    }
  };

  const putBytesAsync = async (
    bytes: Uint8Array,
    options?: CasPutOptions,
  ): Promise<CasPutResult> => {
    // Copy caller bytes synchronously before hashing or yielding so post-call mutations
    // cannot publish mismatched bytes over a concurrent repair.
    const snapshot = new Uint8Array(bytes);
    const sha256 = sha256Hex(snapshot);
    const target = pathOf(sha256);
    const dir = dirname(target);
    const wantSync = options?.sync !== false;
    const tempPath = join(tmpDir, `${sha256}.${randomUUID()}.tmp`);
    let tempPhaseEntered = false;

    try {
      const initial = await inspectBlobAsync(target, sha256, snapshot.byteLength);
      if (initial === "intact") {
        if (wantSync) await syncExistingDurableAsync(target, dir);
        return { sha256, sizeBytes: snapshot.byteLength, path: target, existed: true };
      }

      let needDurablePublish = wantSync || initial === "corrupt";
      let tempSynced = needDurablePublish;

      if (!existsSync(tmpDir)) await mkdir(tmpDir, { recursive: true });
      if (!existsSync(dir)) await mkdir(dir, { recursive: true });
      tempPhaseEntered = true;

      if (!tempSynced) {
        await writeFile(tempPath, snapshot, { flag: "wx", mode: 0o644 });
      } else {
        const handle = await open(tempPath, "wx", 0o644);
        try {
          await handle.writeFile(snapshot);
          await handle.datasync();
        } finally {
          await handle.close();
        }
      }

      let state: BlobState = initial;
      let quarantinedPath: string | undefined;

      for (let attempt = 0; attempt < MAX_PUBLISH_ATTEMPTS; attempt++) {
        if (state === "corrupt") {
          if (!tempSynced) {
            await datasyncFileAsync(tempPath);
            tempSynced = true;
          }
          needDurablePublish = true;
          const moved = await quarantineTargetAsync(target, sha256);
          if (moved !== undefined) quarantinedPath = moved;
        }

        try {
          await link(tempPath, target);
          if (needDurablePublish) {
            await fsyncParentDirAsync(dir);
            if (quarantinedPath !== undefined) await fsyncParentDirAsync(quarantineDir);
          }
          return {
            sha256,
            sizeBytes: snapshot.byteLength,
            path: target,
            existed: false,
            ...(quarantinedPath !== undefined ? { quarantinedPath } : {}),
          };
        } catch (error) {
          if (!isExists(error)) throw error;
        }

        state = await inspectBlobAsync(target, sha256, snapshot.byteLength);
        if (state === "intact") {
          if (needDurablePublish) {
            await syncExistingDurableAsync(target, dir);
            if (quarantinedPath !== undefined) await fsyncParentDirAsync(quarantineDir);
          }
          return {
            sha256,
            sizeBytes: snapshot.byteLength,
            path: target,
            existed: true,
            ...(quarantinedPath !== undefined ? { quarantinedPath } : {}),
          };
        }
      }

      throw new CasError({
        operation: "putBytesAsync",
        sha256,
        code: "CAS_IO_ERROR",
        message: `Failed to publish CAS blob ${sha256} after ${MAX_PUBLISH_ATTEMPTS} attempts.`,
      });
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
      if (tempPhaseEntered) {
        await unlink(tempPath).catch(() => {});
      }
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
