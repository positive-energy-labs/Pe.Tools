import { randomUUID } from "node:crypto";
import { constants, existsSync, lstatSync, readFileSync, statSync } from "node:fs";
import { mkdir, open, rename, stat, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { sha256Hex } from "@pe/host-contracts/node/kinds";
import { Schema } from "effect";

export class CasError extends Schema.TaggedError<CasError>()("CasError", {
  operation: Schema.String,
  sha256: Schema.String,
  code: Schema.String,
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export const isSha256Hex = (value: string): boolean =>
  typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const isMissing = (error: unknown) =>
  typeof error === "object" &&
  error !== null &&
  "code" in error &&
  (error.code === "ENOENT" || error.code === "ENOTDIR");

function ioError(operation: string, sha256: string, cause: unknown) {
  return new CasError({
    operation,
    sha256,
    code: "CAS_IO_ERROR",
    message: `Failed to ${operation} CAS blob ${sha256}.`,
    cause,
  });
}

// Only the disposable pool receives a digest already verified by HeavyReadCache or staging.
export type CasPutOptions = { sync?: boolean; sha256?: never } | { sync: false; sha256: string };

async function inspect(path: string, sha256: string, size: number, durable: boolean) {
  try {
    const info = await stat(path);
    if (!info.isFile() || info.size !== size) return "corrupt";
    await using file = await open(path, durable && process.platform === "win32" ? "r+" : "r");
    if (sha256Hex(await file.readFile()) !== sha256) return "corrupt";
    // A previous or competing put may have skipped syncing. Verify and flush the same handle.
    if (durable) {
      await file.datasync();
      await syncParent(dirname(path));
    }
    return "intact";
  } catch (error) {
    if (isMissing(error)) return "missing";
    throw ioError("verify", sha256, error);
  }
}

async function syncParent(dir: string) {
  if (process.platform === "win32") return;
  await using parent = await open(dir, constants.O_RDONLY | constants.O_DIRECTORY);
  await parent.sync();
}

export type CasStore = ReturnType<typeof createCasStore>;

/** One immutable byte pool under <root>/blobs/sha256/<aa>/<sha>. */
export function createCasStore(rootDir: string, role: "retained" | "disposable" = "retained") {
  const local = (path: string) => {
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink())
      throw Error(`Unexpected link in blob storage at ${path}`);
    return path;
  };
  const shardsRoot = () => {
    // A retained root can name relocated storage. The cache owns its root and must
    // recheck it after resets so disposal cannot follow a link into retained bytes.
    if (role === "disposable") local(rootDir);
    const blobs = local(join(rootDir, "blobs"));
    return local(join(blobs, "sha256"));
  };
  const pathOf = (sha256: string) => {
    if (!isSha256Hex(sha256))
      throw new CasError({
        operation: "pathOf",
        sha256,
        code: "CAS_INVALID_SHA256",
        message: `Invalid SHA-256 blob key "${sha256}".`,
      });
    const shard = local(join(shardsRoot(), sha256.slice(0, 2)));
    return local(join(shard, sha256));
  };

  const putBytesAsync = async (
    bytes: Uint8Array,
    { sync = true, sha256: verified }: CasPutOptions = {},
  ) => {
    // Capture both bytes and policy before yielding, including views backed by shared memory.
    const snapshot = new Uint8Array(bytes);
    const sha256 = verified ?? sha256Hex(snapshot);
    const path = pathOf(sha256);
    const blob = { sha256, path, sizeBytes: snapshot.byteLength };
    const dir = dirname(path);
    const existing = await inspect(path, sha256, blob.sizeBytes, sync);
    if (existing === "intact") return { ...blob, existed: true };

    // Healing always forces the file and its parent, even for disposable bytes.
    const durable = sync || existing === "corrupt";
    const temporary = join(dir, `.${sha256}.${randomUUID()}.tmp`);
    let ownsTemp = false;
    try {
      await mkdir(dir, { recursive: true });
      {
        await using handle = await open(temporary, "wx", 0o644);
        ownsTemp = true;
        await handle.writeFile(snapshot);
        if (durable) await handle.datasync();
      }
      try {
        await rename(temporary, path);
        ownsTemp = false;
      } catch (error) {
        // Accept a competing writer only after verifying its bytes and requested durability.
        if ((await inspect(path, sha256, blob.sizeBytes, durable)) !== "intact") throw error;
        return { ...blob, existed: true };
      }
      if (durable) await syncParent(dir);
      return { ...blob, existed: false };
    } catch (error) {
      if (error instanceof CasError) throw error;
      throw ioError("write", sha256, error);
    } finally {
      if (ownsTemp) await unlink(temporary).catch(() => {});
    }
  };

  const statBlob = (sha256: string) => {
    const path = pathOf(sha256);
    try {
      const info = statSync(path, { throwIfNoEntry: false });
      return info?.isFile() ? { sha256, sizeBytes: info.size, path } : null;
    } catch (error) {
      if (isMissing(error)) return null;
      throw ioError("stat", sha256, error);
    }
  };

  const getBytes = (sha256: string) => {
    const path = pathOf(sha256);
    let data: Buffer;
    try {
      data = readFileSync(path);
    } catch (error) {
      if (isMissing(error)) return null;
      throw ioError("read", sha256, error);
    }
    const actual = sha256Hex(data);
    if (actual !== sha256)
      throw new CasError({
        operation: "getBytes:verify",
        sha256,
        code: "CAS_HASH_MISMATCH",
        message: `CAS blob ${sha256} failed integrity check (actual ${actual}).`,
      });
    return data;
  };

  function getJson<T = unknown>(sha256: string): T | null {
    const data = getBytes(sha256);
    if (!data) return null;
    try {
      return JSON.parse(data.toString("utf8")) as T;
    } catch (cause) {
      throw new CasError({
        operation: "getJson",
        sha256,
        code: "CAS_JSON_DECODE",
        message: `CAS blob ${sha256} is not valid JSON.`,
        cause,
      });
    }
  }

  return {
    shardsRoot,
    pathOf,
    stat: statBlob,
    has: (sha256: string) => isSha256Hex(sha256) && existsSync(pathOf(sha256)),
    putBytesAsync,
    getBytes,
    getJson,
  };
}
