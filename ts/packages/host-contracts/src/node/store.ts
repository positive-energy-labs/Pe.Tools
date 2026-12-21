import type { At, HomePath, HomeRoot, StatePath, StateRoot, Stored } from "../storage-types.ts";
import { sha256Hex } from "./store-values.ts";
import { createHash, randomUUID, type Hash } from "node:crypto";
import {
  closeSync,
  fstatSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import type { HomeWrite } from "../storage-types.ts";
import { mintHomePath, mintStatePath } from "../store-paths.ts";
import { StoredFile } from "./kinds.ts";

import { productPathNames } from "../contracts/product.ts";

export { sha256Hex } from "./store-values.ts";

export const under = (root: string, segments: readonly string[]): string => {
  for (const segment of segments)
    if (!segment || segment === "." || segment === ".." || /[\\/]/.test(segment))
      throw Error(`'${segment}' is not one path segment, so no stored path is made from it.`);
  return join(root, ...segments);
};

const errno = (error: unknown) =>
  typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
    ? error.code
    : "";
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
// FOOTGUN: Windows scanners can hold the destination open for milliseconds and cause rename to fail.
const TRANSIENT = new Set(["EPERM", "EBUSY", "EACCES"]);
const pause = (ms: number) => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const temporaryPath = (path: string) => path + "." + randomUUID() + ".tmp";
const ensureParent = (path: string) => mkdirSync(dirname(path), { recursive: true });

class StateOverLimit extends Error {
  constructor(path: string, maxBytes: number) {
    super(`Saved state at ${path} is over its limit of ${maxBytes} bytes`);
  }
}

function readAtMost(path: string, maxBytes: number): Buffer {
  const file = openSync(path, "r");
  try {
    if (fstatSync(file).size > maxBytes) throw new StateOverLimit(path, maxBytes);
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      const chunk = Buffer.allocUnsafe(Math.min(1 << 20, maxBytes + 1 - total));
      const read = readSync(file, chunk, 0, chunk.length, null);
      if (read === 0) return Buffer.concat(chunks, total);
      chunks.push(chunk.subarray(0, read));
      total += read;
      if (total > maxBytes) throw new StateOverLimit(path, maxBytes);
    }
  } finally {
    closeSync(file);
  }
}

const readOrNull = (path: string, maxBytes?: number): Buffer | null => {
  for (let attempt = 0; ; attempt++)
    try {
      return maxBytes === undefined ? readFileSync(path) : readAtMost(path, maxBytes);
    } catch (error) {
      if (errno(error) === "ENOENT") return null;
      if (attempt >= 3 || !TRANSIENT.has(errno(error))) throw error;
      pause(25 * 2 ** attempt);
    }
};

function writeOpenFile(file: number, bytes: Uint8Array | string, sync: boolean) {
  writeFileSync(file, bytes);
  if (sync) {
    try {
      fsyncSync(file);
    } catch {}
  }
}

const NO_HARD_LINK = new Set(["ENOTSUP", "ENOSYS", "EOPNOTSUPP", "EXDEV"]);
const alreadyExists = (path: string) =>
  Object.assign(new Error(`${path} already exists`), { code: "EEXIST" });

function writeAtomic(path: string, bytes: Uint8Array | string, exclusive = false): void {
  ensureParent(path);
  const temporary = temporaryPath(path);
  let linkable = true;
  try {
    const file = openSync(temporary, "wx", 0o600);
    try {
      writeOpenFile(file, bytes, true);
    } finally {
      closeSync(file);
    }
    for (let attempt = 0; ; attempt++) {
      try {
        if (!exclusive) return renameSync(temporary, path);
        if (linkable) {
          linkSync(temporary, path);
          return removeFile(temporary);
        }
        // TODO: 2026-12-21 Make creation exclusive on volumes without hard links before allowing concurrent creators. A rename can overwrite a racing create.
        if (readOrNull(path) !== null) throw alreadyExists(path);
        return renameSync(temporary, path);
      } catch (error) {
        if (linkable && NO_HARD_LINK.has(errno(error))) {
          linkable = false;
          attempt--;
          continue;
        }
        if (attempt >= 5 || !TRANSIENT.has(errno(error))) throw error;
        pause(25 * 2 ** attempt);
      }
    }
  } catch (error) {
    removeFile(temporary);
    throw error;
  }
}

function writeHomeFile(
  path: string,
  bytes: Uint8Array | string,
  opts: {
    expectSha256: string | null;
    blobRoot?: StatePath;
  },
): HomeWrite {
  const next = Buffer.from(bytes);
  const conflict = (actualSha256: string | null): HomeWrite => ({
    ok: false,
    kind: "conflict",
    actualSha256,
  });
  if (opts.expectSha256 === null) {
    const present = readOrNull(path);
    if (present) return conflict(sha256Hex(present));
    const sha256 = sha256Hex(next);
    try {
      writeAtomic(path, next, true);
    } catch (error) {
      if (errno(error) !== "EEXIST") throw error;
      const actual = readOrNull(path);
      return conflict(actual && sha256Hex(actual));
    }
    return { ok: true, sha256, priorSha256: null, priorBlob: null };
  }
  const prior = readOrNull(path);
  const priorSha256 = prior && sha256Hex(prior);
  if (!prior || priorSha256 !== opts.expectSha256) return conflict(priorSha256);
  const priorBlob = opts.blobRoot ? restBlob(opts.blobRoot, opts.expectSha256, prior) : null;
  // TODO: 2026-12-21 Serialize comparison and rename before allowing concurrent writers. Two processes can pass the same hash check and lose an edit.
  const sha256 = sha256Hex(next);
  writeAtomic(path, next, false);
  return { ok: true, sha256, priorSha256, priorBlob };
}

function restBlob(blobRoot: StatePath, sha256: string, bytes: Uint8Array): StatePath {
  const blob = mintStatePath(join(blobRoot, "sha256", sha256));
  const rests = () => {
    const copy = readOrNull(blob);
    return copy !== null && sha256Hex(copy) === sha256;
  };
  if (!rests()) {
    changeState(blob, (prior) => (prior && sha256Hex(prior) === sha256 ? undefined : bytes));
    if (!rests())
      throw Error(`The copy at '${blob}' does not read back as the bytes it was given.`);
  }
  return blob;
}

type StateRead<T> =
  | { kind: "ok"; value: T }
  | { kind: "missing" }
  | { kind: "unavailable"; error: StateUnavailable };

export class StateUnavailable extends Error {
  constructor(path: StatePath, cause: unknown) {
    super(`Saved state is unavailable at ${path}`, { cause });
  }
}

export class StateRejected extends StateUnavailable {}

const unavailable = (path: StatePath, cause: unknown) => ({
  kind: "unavailable" as const,
  error: new StateUnavailable(path, cause),
});

export function stateValue<T>(result: StateRead<T>): T | undefined {
  if (result.kind === "unavailable") throw result.error;
  return result.kind === "ok" ? result.value : undefined;
}

const reported = new Set<StatePath>();

function decodeState<T>(
  path: StatePath,
  bytes: Buffer | null,
  decode: (bytes: Buffer) => T,
  onInvalid: "discard" | "keep" | "fence" = "discard",
): StateRead<T> {
  if (bytes === null) return { kind: "missing" };
  try {
    return { kind: "ok", value: decode(bytes) };
  } catch (error) {
    if (onInvalid === "keep") return unavailable(path, error);
    if (!reported.has(path)) {
      reported.add(path);
      const reason = error instanceof SyntaxError ? "Invalid JSON" : message(error);
      console.warn(
        "Ignored saved state " + path + ": " + reason.replace(/\s+/g, " ").slice(0, 500),
      );
    }
    return onInvalid === "fence"
      ? { kind: "unavailable", error: new StateRejected(path, error) }
      : { kind: "missing" };
  }
}

export function readState<T>(
  path: StatePath,
  decode: (bytes: Buffer) => T,
  onInvalid: "discard" | "keep" | "fence" = "discard",
  maxBytes?: number,
): StateRead<T> {
  let bytes: Buffer | null;
  try {
    bytes = readOrNull(path, maxBytes);
  } catch (error) {
    return unavailable(path, error);
  }
  return decodeState(path, bytes, decode, onInvalid);
}

export async function readStateAsync<T>(
  file: string,
  decode: (bytes: Buffer) => T,
  onInvalid: "discard" | "keep" | "fence" = "discard",
  maxBytes?: number,
): Promise<StateRead<T>> {
  const path = mintStatePath(file);
  if (maxBytes !== undefined) return readState(path, decode, onInvalid, maxBytes);
  let bytes: Buffer | null;
  for (let attempt = 0; ; attempt++)
    try {
      bytes = await readFile(path);
      break;
    } catch (error) {
      if (errno(error) === "ENOENT") return { kind: "missing" };
      if (attempt >= 3 || !TRANSIENT.has(errno(error))) return unavailable(path, error);
      await new Promise((resolve) => setTimeout(resolve, 25 * 2 ** attempt));
    }
  return decodeState(path, bytes, decode, onInvalid);
}

function decodeStoredValue<T>(file: StoredFile<T, At>, bytes: Buffer) {
  const parsed = file.kind.schema.safeParse(
    file.kind.parseBytes
      ? file.kind.parseBytes(bytes)
      : (file.kind.parse ?? JSON.parse)(bytes.toString("utf8").replace(/^\uFEFF/, "")),
  );
  if (!parsed.success) throw Error(z.prettifyError(parsed.error));
  return parsed.data;
}

function decodeStored<T>(file: StoredFile<T, At>, bytes: Buffer) {
  return { kind: "ok", value: decodeStoredValue(file, bytes), sha256: sha256Hex(bytes) } as const;
}

function appendStoredLine(path: string, line: string): string {
  ensureParent(path);
  const file = openSync(path, "a+");
  try {
    const size = fstatSync(file).size;
    const last = Buffer.alloc(1);
    const torn = size > 0 && readSync(file, last, 0, 1, size - 1) === 1 && last[0] !== 0x0a;
    // TODO: 2026-12-21 Use a serialized append before storing these logs on network volumes where writers can interleave.
    const text = `${torn ? "\n" : ""}${line}\n`;
    writeOpenFile(file, text, false);
    return text;
  } finally {
    closeSync(file);
  }
}

export function read<T>(
  file: StoredFile<T, "state">,
): Exclude<Stored<T>, { kind: "kept" }> | Extract<StateRead<T>, { kind: "unavailable" }>;
export function read<T>(file: StoredFile<T, "home">): Stored<T>;
export function read<T>(
  file: StoredFile<T, At>,
): Stored<T> | Extract<StateRead<T>, { kind: "unavailable" }> {
  StoredFile.assert(file);
  const decode = (bytes: Buffer) => decodeStored(file, bytes);
  if (file.isState()) {
    const result = readState(file.path, decode, file.kind.onInvalid, file.kind.maxBytes);
    return result.kind === "ok" ? result.value : result;
  }
  try {
    const bytes = readOrNull(file.path);
    return bytes ? decode(bytes) : { kind: "missing" };
  } catch (error) {
    return { kind: "kept", reason: message(error) };
  }
}

const updating = new Set<StatePath>();

function serializeStateSync<A>(path: StatePath, work: () => A): A {
  if (updating.has(path)) throw Error("Nested state update at " + path);
  updating.add(path);
  try {
    return work();
  } finally {
    updating.delete(path);
  }
}

function changeState(
  path: StatePath,
  change: (bytes: Buffer | null) => Uint8Array | string | undefined,
  maxBytes?: number,
) {
  serializeStateSync(path, () => {
    let bytes: Buffer | null;
    try {
      bytes = readOrNull(path, maxBytes);
    } catch (error) {
      throw new StateUnavailable(path, error);
    }
    const next = change(bytes);
    if (next === undefined) return;
    if (maxBytes !== undefined && Buffer.byteLength(next) > maxBytes)
      throw new StateOverLimit(path, maxBytes);
    writeAtomic(path, next);
  });
}

export function createStateCache<T, P>(file: StoredFile<T, "state">, project: (value: T) => P) {
  let cached: { hash: Hash; digest: string; value: P } | undefined;
  const decode = (bytes: Buffer) => {
    const hash = createHash("sha256").update(bytes);
    const digest = hash.copy().digest("hex");
    return cached?.digest === digest
      ? { kind: "cached" as const, value: cached.value }
      : { kind: "decoded" as const, value: decodeStoredValue(file, bytes), hash, digest };
  };
  const finish = (found: StateRead<ReturnType<typeof decode>>): StateRead<P> => {
    if (found.kind === "ok") {
      const decoded = found.value;
      if (decoded.kind === "cached") return { kind: "ok", value: decoded.value };
      try {
        const value = project(decoded.value);
        cached = { hash: decoded.hash, digest: decoded.digest, value };
        return { kind: "ok", value };
      } catch (error) {
        cached = undefined;
        return unavailable(file.path, error);
      }
    }
    cached = undefined;
    return found;
  };
  return {
    matchesDigest(digest: string): boolean {
      return cached !== undefined && digest === cached.digest;
    },
    read(): StateRead<P> {
      return finish(readState(file.path, decode, file.kind.onInvalid, file.kind.maxBytes));
    },
    async readAsync(): Promise<StateRead<P>> {
      return finish(
        await readStateAsync(file.path, decode, file.kind.onInvalid, file.kind.maxBytes),
      );
    },
    committed(value: P, bytes: string, append = false): void {
      const hash = append ? cached?.hash : createHash("sha256");
      if (!hash) return;
      hash.update(bytes);
      cached = { hash, digest: hash.copy().digest("hex"), value };
    },
  };
}

export function updateState<T>(
  file: StoredFile<T, "state">,
  change: (value: T | undefined) => T | undefined,
): T | undefined;
export function updateState<T, Output>(
  file: StoredFile<T, "state">,
  change: (value: T | undefined) => Output,
  encode: (value: Output) => Uint8Array | string,
): Output;
export function updateState<T, Output>(
  file: StoredFile<T, "state">,
  change: (value: T | undefined) => Output,
  encode: (value: Output) => Uint8Array | string = JSON.stringify,
): Output {
  StoredFile.assert(file, ["state"]);
  let next!: Output;
  changeState(
    file.path,
    (bytes) => {
      const read = decodeState(
        file.path,
        bytes,
        (raw) => decodeStored<T>(file, raw).value,
        file.kind.onInvalid,
      );
      const value = stateValue(read);
      const current = read.kind === "missing" ? file.kind.empty?.() : value;
      next = change(current);
      return next === undefined || (read.kind === "ok" && Object.is(next, current))
        ? undefined
        : encode(next);
    },
    file.kind.maxBytes,
  );
  return next;
}
export const appendStateLine = appendStoredLine;

const removeFile = (path: string) => rmSync(path, { force: true });

function writeHome<T>(
  file: StoredFile<T, "home">,
  bytes: Uint8Array | string,
  expectSha256: string | null,
  options?: { readonly restPrior?: boolean },
): HomeWrite {
  StoredFile.assert(file, ["home"]);
  return writeHomeFile(file.path, bytes, {
    expectSha256,
    ...(options?.restPrior === false ? {} : { blobRoot: file.machine.blobs }),
  });
}

function stateMarker(file: StoredFile<string, "state">) {
  StoredFile.assert(file, ["state"]);
  const target = file.path;
  return {
    present: () => !!statSync(target, { throwIfNoEntry: false }),
    set(present: boolean): void {
      changeState(target, (prior) => {
        if (present) return prior === null ? "" : undefined;
        if (prior !== null) removeFile(target);
        return undefined;
      });
    },
  };
}

function updateFence<T, Output>(
  file: StoredFile<T, "state">,
  change: (current: StateRead<T>) => Output,
  encode: (value: Output) => Uint8Array | string = JSON.stringify,
): void {
  StoredFile.assert(file, ["state"]);
  if (file.kind.onInvalid !== "fence") throw Error("Expected a replay fence");
  changeState(
    file.path,
    (bytes) =>
      encode(
        change(decodeState(file.path, bytes, (raw) => decodeStored(file, raw).value, "fence")),
      ),
    file.kind.maxBytes,
  );
}

function writeRunOutput<T>(file: StoredFile<T, "state">, bytes: Uint8Array | string): void {
  StoredFile.assert(file, ["state"]);
  changeState(file.path, (prior) => {
    const read = decodeState(
      file.path,
      prior,
      (raw) => decodeStored(file, raw),
      file.kind.onInvalid,
    );
    if (stateValue(read) && prior) restBlob(file.machine.blobs, sha256Hex(prior), prior);
    return bytes;
  });
}

const rest = (
  machine: StateRoot,
  bytes: Uint8Array | string,
): { sha256: string; blob: StatePath } => {
  const sha256 = sha256Hex(bytes);
  return { sha256, blob: restBlob(machine.blobs, sha256, Buffer.from(bytes)) };
};

function publishStateArtifact(file: StoredFile<unknown, "state">, bytes: Buffer): void {
  StoredFile.assert(file, ["state"]);
  const hash = sha256Hex(bytes);
  const exactAddress = basename(file.path).startsWith(hash + ".");
  changeState(file.path, (prior) => {
    if (!prior) return bytes;
    if (prior.equals(bytes)) return;
    const decoded = decodeState(file.path, prior, (raw) => {
      if (exactAddress) {
        if (sha256Hex(raw) !== hash) throw Error("Artifact hash does not match its address");
        return true;
      }
      return decodeStored(file, raw);
    });
    if (stateValue(decoded))
      throw Error("ContentAddressCorruption: artifact differs at " + file.path);
    return bytes;
  });
}

type DerivedDir<P extends HomePath | StatePath = HomePath | StatePath> = {
  readonly path: P;
  readonly machine: StateRoot;
  readonly file: (name: string) => P;
};

const derivedName = (key: string, bytes: Uint8Array | string) => `${key}.${sha256Hex(bytes)}`;

function readDerivedIn<P extends HomePath | StatePath>(
  dir: DerivedDir<P>,
  key: string,
): DerivedFile<P> | null {
  let names: string[];
  try {
    names = readdirSync(dir.path);
  } catch {
    return null;
  }
  for (const name of names.filter((name) => name.startsWith(`${key}.`)).sort()) {
    const path = dir.file(name);
    if (dir.path === dir.machine.derived) {
      const read = readState(mintStatePath(path), (bytes) => {
        if (name !== derivedName(key, bytes)) throw Error("Its name does not match its bytes");
        return bytes;
      });
      if (read.kind === "ok") return { path, bytes: read.value };
    } else {
      try {
        const bytes = readOrNull(path);
        if (bytes && name === derivedName(key, bytes)) return { path, bytes };
      } catch {}
    }
  }
  return null;
}

function writeDerivedIn<P extends HomePath | StatePath>(
  dir: DerivedDir<P>,
  key: string,
  bytes: Uint8Array | string,
): DerivedFile<P> {
  const path = dir.file(derivedName(key, bytes));
  const expected = sha256Hex(bytes);
  if (dir.path === dir.machine.derived) {
    changeState(mintStatePath(path), (current) =>
      current && sha256Hex(current) === expected ? undefined : bytes,
    );
  } else {
    const made = writeHomeFile(path, bytes, { expectSha256: null, blobRoot: dir.machine.blobs });
    if (!made.ok && made.actualSha256 && made.actualSha256 !== expected)
      writeHomeFile(path, bytes, { expectSha256: made.actualSha256, blobRoot: dir.machine.blobs });
  }
  return { path, bytes: Buffer.from(bytes) };
}

type DerivedFile<P extends HomePath | StatePath = HomePath | StatePath> = {
  readonly path: P;
  readonly bytes: Buffer;
};
const derivedDir = <P extends HomePath | StatePath>(
  path: P,
  machine: StateRoot,
  mint: (path: string) => P,
): DerivedDir<P> => ({ path, machine, file: (name) => mint(under(path, [name])) });
type DerivedStore = {
  read: (key: string) => DerivedFile | null;
  write: (key: string, bytes: Uint8Array | string) => DerivedFile;
};
function derivedFiles(root: HomeRoot | StateRoot): DerivedStore {
  const dir: DerivedDir =
    "machine" in root
      ? derivedDir(
          mintHomePath(under(root.root, [productPathNames.derivedDirectoryName])),
          root.machine,
          mintHomePath,
        )
      : derivedDir(root.derived, root, mintStatePath);
  return {
    read: (key: string) => readDerivedIn(dir, key),
    write: (key: string, bytes: Uint8Array | string) => writeDerivedIn(dir, key, bytes),
  };
}

export const storedFiles = {
  writeHome,
  stateMarker,
  updateFence,
  writeRunOutput,
  publishArtifact: publishStateArtifact,
  rest,
  derived: derivedFiles,
};
