import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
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
  /**
   * Fsync the temp file before publish and the parent directory after publish. Default `true`
   * (authority blobs); `false` skips syncing on first writes (published via link-if-absent so an
   * unsynced write can never replace an existing durable blob) to match `cache.db`
   * `synchronous=NORMAL`, while heals of corrupt blobs always sync before rename.
   */
  readonly sync?: boolean;
}

export interface CasPutSyncOptions {
  /**
   * Optional guard invoked with the existing mismatched bytes before `putBytes` heals over them.
   * Throw (for example `ContentAddressCorruption`) to abort the heal without modifying the blob.
   */
  readonly beforeHeal?: (existing: Buffer, path: string) => void;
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
  readonly putBytes: (bytes: Uint8Array, options?: CasPutSyncOptions) => CasPutResult;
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

type ExistingBlob =
  | { readonly state: "missing" }
  | { readonly state: "intact" }
  | { readonly state: "corrupt"; readonly bytes: Buffer | null };

/**
 * Tracks shard directories and blobs whose durability flush has not yet completed (either because
 * a prior parent-dir fsync failed, or because `{ sync: false }` published via link-if-absent).
 * Generation counters avoid clearing a newer concurrent publish when an earlier flush finishes;
 * entries are deleted as soon as the latest generation is flushed.
 */
const pendingDirGen = new Map<string, number>();
const pendingFileGen = new Map<string, number>();

const markDirty = (map: Map<string, number>, key: string): void => {
  map.set(key, (map.get(key) ?? 0) + 1);
};

const clearIfCurrent = (map: Map<string, number>, key: string, gen: number | undefined): void => {
  if (gen !== undefined && map.get(key) === gen) {
    map.delete(key);
  }
};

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
    await handle.datasync();
  } finally {
    await handle.close();
  }
};

const flushDirSync = (dir: string): void => {
  const gen = pendingDirGen.get(dir);
  fsyncParentDirSync(dir);
  clearIfCurrent(pendingDirGen, dir, gen);
};

const flushDirAsync = async (dir: string): Promise<void> => {
  const gen = pendingDirGen.get(dir);
  await fsyncParentDirAsync(dir);
  clearIfCurrent(pendingDirGen, dir, gen);
};

const ensureDurableSync = (target: string, dir: string): void => {
  const fileGen = pendingFileGen.get(target);
  if (fileGen !== undefined) {
    fsyncFileSync(target);
    clearIfCurrent(pendingFileGen, target, fileGen);
    flushDirSync(dir);
    return;
  }
  if (pendingDirGen.has(dir)) {
    flushDirSync(dir);
  }
};

const ensureDurableAsync = async (target: string, dir: string): Promise<void> => {
  const fileGen = pendingFileGen.get(target);
  if (fileGen !== undefined) {
    await fsyncFileAsync(target);
    clearIfCurrent(pendingFileGen, target, fileGen);
    await flushDirAsync(dir);
    return;
  }
  if (pendingDirGen.has(dir)) {
    await flushDirAsync(dir);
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

  const inspectBlobSync = (
    target: string,
    sha256: string,
    expectedBytes: number,
    readMismatchBytes = false,
  ): ExistingBlob => {
    try {
      const info = statSync(target);
      if (!info.isFile()) return { state: "corrupt", bytes: null };
      if (info.size !== expectedBytes) {
        return {
          state: "corrupt",
          bytes: readMismatchBytes ? readFileSync(target) : null,
        };
      }
      const bytes = readFileSync(target);
      return sha256Hex(bytes) === sha256 ? { state: "intact" } : { state: "corrupt", bytes };
    } catch (error) {
      if (isMissing(error)) return { state: "missing" };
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
  ): Promise<ExistingBlob> => {
    try {
      const info = await stat(target);
      if (!info.isFile() || info.size !== expectedBytes) return { state: "corrupt", bytes: null };
      const bytes = await readFile(target);
      return sha256Hex(bytes) === sha256 ? { state: "intact" } : { state: "corrupt", bytes };
    } catch (error) {
      if (isMissing(error)) return { state: "missing" };
      throw new CasError({
        operation: "stat",
        sha256,
        code: "CAS_IO_ERROR",
        message: `Failed to verify existing CAS blob ${sha256}.`,
        cause: error,
      });
    }
  };

  const putBytes = (bytes: Uint8Array, options?: CasPutSyncOptions): CasPutResult => {
    // Copy caller bytes before hashing so mutations (including SharedArrayBuffer) cannot
    // publish bytes whose content disagrees with the computed address.
    const snapshot = new Uint8Array(bytes);
    const sha256 = sha256Hex(snapshot);
    const target = pathOf(sha256);
    const dir = dirname(target);
    const readMismatch = options?.beforeHeal !== undefined;
    let callerRefusal: unknown;
    const checkBeforeHeal = (existing: Buffer | null): void => {
      if (!options?.beforeHeal || existing === null) return;
      try {
        options.beforeHeal(existing, target);
      } catch (error) {
        callerRefusal = error;
        throw error;
      }
    };

    const tempPath = join(dir, `.${sha256}.${randomUUID()}.tmp`);
    let tempCreated = false;
    try {
      const initial = inspectBlobSync(target, sha256, snapshot.byteLength, readMismatch);
      if (initial.state === "intact") {
        ensureDurableSync(target, dir);
        return { sha256, sizeBytes: snapshot.byteLength, path: target, existed: true };
      }
      if (initial.state === "corrupt") {
        checkBeforeHeal(initial.bytes);
      }

      mkdirSync(dir, { recursive: true });
      const fd = openSync(tempPath, "wx", 0o644);
      tempCreated = true;
      try {
        let offset = 0;
        while (offset < snapshot.byteLength) {
          offset += writeSync(fd, snapshot, offset, snapshot.byteLength - offset);
        }
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }

      const publishNew = (): CasPutResult | null => {
        try {
          linkSync(tempPath, target);
        } catch (error) {
          if (isExists(error)) return null;
          if (inspectBlobSync(target, sha256, snapshot.byteLength).state === "intact") {
            ensureDurableSync(target, dir);
            return { sha256, sizeBytes: snapshot.byteLength, path: target, existed: true };
          }
          throw error;
        }
        pendingFileGen.delete(target);
        markDirty(pendingDirGen, dir);
        flushDirSync(dir);
        return { sha256, sizeBytes: snapshot.byteLength, path: target, existed: false };
      };

      if (initial.state === "missing") {
        // First writes publish via link-if-absent so a concurrent publish or conflict is never
        // overwritten without re-verification.
        const created = publishNew();
        if (created !== null) return created;

        const raced = inspectBlobSync(target, sha256, snapshot.byteLength, readMismatch);
        if (raced.state === "intact") {
          ensureDurableSync(target, dir);
          return { sha256, sizeBytes: snapshot.byteLength, path: target, existed: true };
        }
        if (raced.state === "missing") {
          const retried = publishNew();
          if (retried !== null) return retried;
          const racedAgain = inspectBlobSync(target, sha256, snapshot.byteLength, readMismatch);
          if (racedAgain.state === "intact") {
            ensureDurableSync(target, dir);
            return { sha256, sizeBytes: snapshot.byteLength, path: target, existed: true };
          }
          if (racedAgain.state === "corrupt") checkBeforeHeal(racedAgain.bytes);
        } else {
          checkBeforeHeal(raced.bytes);
        }
      } else {
        // Conditional heal: re-verify target right before rename so we do not replace a
        // concurrent intact repair or a newly-arrived forensic conflict.
        const current = inspectBlobSync(target, sha256, snapshot.byteLength, readMismatch);
        if (current.state === "intact") {
          ensureDurableSync(target, dir);
          return { sha256, sizeBytes: snapshot.byteLength, path: target, existed: true };
        }
        if (current.state === "missing") {
          const created = publishNew();
          if (created !== null) return created;
          const raced = inspectBlobSync(target, sha256, snapshot.byteLength, readMismatch);
          if (raced.state === "intact") {
            ensureDurableSync(target, dir);
            return { sha256, sizeBytes: snapshot.byteLength, path: target, existed: true };
          }
          if (raced.state === "corrupt") checkBeforeHeal(raced.bytes);
        } else if (
          current.bytes !== null &&
          (initial.bytes === null || !current.bytes.equals(initial.bytes))
        ) {
          checkBeforeHeal(current.bytes);
        }
      }

      try {
        renameSync(tempPath, target);
      } catch (error) {
        if (inspectBlobSync(target, sha256, snapshot.byteLength).state === "intact") {
          ensureDurableSync(target, dir);
          return { sha256, sizeBytes: snapshot.byteLength, path: target, existed: true };
        }
        throw error;
      }
      pendingFileGen.delete(target);
      markDirty(pendingDirGen, dir);
      flushDirSync(dir);
      return { sha256, sizeBytes: snapshot.byteLength, path: target, existed: false };
    } catch (error) {
      if (error === callerRefusal || error instanceof CasError) throw error;
      throw new CasError({
        operation: "putBytes",
        sha256,
        code: "CAS_IO_ERROR",
        message: `Failed to write CAS blob ${sha256}.`,
        cause: error,
      });
    } finally {
      if (tempCreated) {
        try {
          unlinkSync(tempPath);
        } catch {
          // Temp file already renamed or removed.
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
    const tempPath = join(dir, `.${sha256}.${randomUUID()}.tmp`);
    let tempCreated = false;

    try {
      const initial = await inspectBlobAsync(target, sha256, snapshot.byteLength);
      if (initial.state === "intact") {
        if (wantSync) await ensureDurableAsync(target, dir);
        return { sha256, sizeBytes: snapshot.byteLength, path: target, existed: true };
      }

      let tempSynced = initial.state === "corrupt" || wantSync;
      if (!createdDirs.has(dir)) {
        await mkdir(dir, { recursive: true });
        createdDirs.add(dir);
      }
      if (!tempSynced) {
        await writeFile(tempPath, snapshot, { flag: "wx", mode: 0o644 });
        tempCreated = true;
      } else {
        const handle = await open(tempPath, "wx", 0o644);
        tempCreated = true;
        try {
          await handle.writeFile(snapshot);
          await handle.datasync();
        } finally {
          await handle.close();
        }
      }

      const ensureTempSynced = async (): Promise<void> => {
        if (tempSynced) return;
        await fsyncFileAsync(tempPath);
        tempSynced = true;
      };

      const publishLink = async (durableLink: boolean): Promise<CasPutResult | null> => {
        try {
          await link(tempPath, target);
        } catch (error) {
          if (isExists(error)) return null;
          if ((await inspectBlobAsync(target, sha256, snapshot.byteLength)).state === "intact") {
            if (wantSync) await ensureDurableAsync(target, dir);
            return { sha256, sizeBytes: snapshot.byteLength, path: target, existed: true };
          }
          throw error;
        }
        if (durableLink) {
          pendingFileGen.delete(target);
          markDirty(pendingDirGen, dir);
          await flushDirAsync(dir);
        } else {
          markDirty(pendingFileGen, target);
          markDirty(pendingDirGen, dir);
        }
        return { sha256, sizeBytes: snapshot.byteLength, path: target, existed: false };
      };

      if (initial.state === "missing") {
        // First writes (including unsynced sync:false) publish ONLY via link-if-absent,
        // so a delayed unsynced writer can never overwrite a durable publish or heal.
        const created = await publishLink(tempSynced);
        if (created !== null) return created;

        const raced = await inspectBlobAsync(target, sha256, snapshot.byteLength);
        if (raced.state === "intact") {
          if (wantSync) await ensureDurableAsync(target, dir);
          return { sha256, sizeBytes: snapshot.byteLength, path: target, existed: true };
        }
        if (raced.state === "missing") {
          const retried = await publishLink(tempSynced);
          if (retried !== null) return retried;
          const racedAgain = await inspectBlobAsync(target, sha256, snapshot.byteLength);
          if (racedAgain.state === "intact") {
            if (wantSync) await ensureDurableAsync(target, dir);
            return { sha256, sizeBytes: snapshot.byteLength, path: target, existed: true };
          }
        }
        // Escalating to heal: sync the temp file BEFORE any rename.
        await ensureTempSynced();
      }

      // Conditional heal: temp file is guaranteed datasynced; re-verify target right before rename
      // so we never overwrite a concurrent intact repair.
      const current = await inspectBlobAsync(target, sha256, snapshot.byteLength);
      if (current.state === "intact") {
        await ensureDurableAsync(target, dir);
        return { sha256, sizeBytes: snapshot.byteLength, path: target, existed: true };
      }
      if (current.state === "missing") {
        const created = await publishLink(true);
        if (created !== null) return created;
        if ((await inspectBlobAsync(target, sha256, snapshot.byteLength)).state === "intact") {
          await ensureDurableAsync(target, dir);
          return { sha256, sizeBytes: snapshot.byteLength, path: target, existed: true };
        }
      }

      try {
        await rename(tempPath, target);
      } catch (error) {
        if ((await inspectBlobAsync(target, sha256, snapshot.byteLength)).state === "intact") {
          await ensureDurableAsync(target, dir);
          return { sha256, sizeBytes: snapshot.byteLength, path: target, existed: true };
        }
        throw error;
      }
      pendingFileGen.delete(target);
      markDirty(pendingDirGen, dir);
      await flushDirAsync(dir);
      return { sha256, sizeBytes: snapshot.byteLength, path: target, existed: false };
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
      if (tempCreated) {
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
