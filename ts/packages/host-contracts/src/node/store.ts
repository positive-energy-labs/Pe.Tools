/**
 * Public operations take kind-minted files. Bare-path I/O stays private here: every caller gets
 * its path, decoder and empty value from the declared kind (routes K-A2).
 *
 * The store kernel (ADR 0039; ADR 0037 rules 5 to 7): one atomic write for machine state, one write
 * door into a home, and one decode at the trust boundary that carries the two failure policies.
 * Readers do not throw on a file that does not decode. Synchronous to serve synchronous owners.
 * ponytail: sync I/O blocks for one small file and passing Windows locks; add an async twin only
 * when a write is measured slow.
 */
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
  statSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { derivedStoreOf, sha256Hex, derivedName, type DerivedStore } from "./store-values.ts";
export { sha256Hex, derivedKey, derivedName } from "./store-values.ts";
import { mintStatePath } from "../store-paths.ts";
import { GeneratedFile, StoredFile } from "./kinds.ts";
import type { HomeWrite } from "../storage-types.ts";
import type { DerivedFile } from "./kinds.ts";
import type {
  At,
  HomePath,
  StateRoot,
  StatePath,
  Stored,
  StoredLog,
  DerivedDir,
} from "../storage-types.ts";

const errno = (error: unknown) =>
  typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
    ? error.code
    : "";
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
/** Windows refuses a rename while a scanner or the indexer holds the target; the hold ends in milliseconds. */
const TRANSIENT = new Set(["EPERM", "EBUSY", "EACCES"]);
const pause = (ms: number) => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const temporaryPath = (path: string) => path + "." + randomUUID() + ".tmp";
/** Drop only unpublished staging files produced by the atomic state writer. */
export const isStateTemporary = (name: string) =>
  /^.+\.[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\.tmp$/.test(name);
export async function scanStateDirectory(directory: string, clean = false): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true }).catch((error) => {
    if (errno(error) === "ENOENT") return [];
    throw error;
  });
  const names: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() && isStateTemporary(entry.name)) {
      if (clean) await rm(join(directory, entry.name), { force: true });
    } else names.push(entry.name);
  }
  return names;
}
const ensureParent = (path: string) => mkdirSync(dirname(path), { recursive: true });

/** A state file over its kind's `maxBytes`: never read past the limit, never written over it. */
export class StateOverLimit extends Error {
  constructor(path: string, maxBytes: number) {
    super(`Saved state at ${path} is over its limit of ${maxBytes} bytes`);
  }
}

/**
 * Through one open handle: a file already over the limit is refused before any byte is read, and
 * one that grows while it is read stops at `maxBytes` + 1 bytes.
 */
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

/** The file's bytes, or null when it is missing. A passing hold is waited out, as a rename is. */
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
    } catch {
      // Best effort: a synced drive may refuse a flush and publication is still atomic.
    }
  }
}

/** A file system with no hard links (a synced drive such as Google Drive) refuses `link` with one of these. */
const NO_HARD_LINK = new Set(["ENOTSUP", "ENOSYS", "EOPNOTSUPP", "EXDEV"]);
const alreadyExists = (path: string) =>
  Object.assign(new Error(`${path} already exists`), { code: "EEXIST" });

/**
 * A temp file in the same directory, then one publish step: a rename over the target, or with
 * `exclusive` a hard link that fails `EEXIST` when the target exists. A reader sees the old bytes
 * or the new ones, never a torn file, first save included. Creates the parent directory.
 */
function writeAtomic(
  path: string,
  bytes: Uint8Array | string,
  exclusive = false,
  /** Runs once the temp file holds every byte, before it publishes; a throw publishes nothing. */
  staged?: () => void,
): void {
  ensureParent(path);
  // A random name keeps two writers from tearing one temp file; a failed write removes its own.
  const temporary = temporaryPath(path);
  let linkable = true;
  try {
    const file = openSync(temporary, "wx", 0o600);
    try {
      writeOpenFile(file, bytes, true);
    } finally {
      closeSync(file);
    }
    staged?.();
    for (let attempt = 0; ; attempt++) {
      try {
        if (!exclusive) return renameSync(temporary, path);
        if (linkable) {
          linkSync(temporary, path);
          return removeFile(temporary);
        }
        // ponytail: with no hard link, the absence check and the rename are two steps, so a
        // creator landing between them is overwritten. Ceiling: one machine, a synced drive, a
        // window of microseconds; the temp file still keeps the target from ever being torn.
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

/** Build output has no authored bytes to preserve. Publish atomically only when bytes differ. */
export function writeGenerated(file: GeneratedFile, bytes: Uint8Array | string): void {
  GeneratedFile.assert(file);
  if (readOrNull(file.path)?.equals(Buffer.from(bytes))) return;
  writeAtomic(file.path, bytes);
}

/**
 * The one way to write into a home (ADR 0037 rule 5): a compare-and-swap on SHA-256.
 * `expectSha256: null` means the file must not exist. Before an overwrite the prior bytes go to
 * `<blobRoot>/sha256/<hash>` on this machine (rule 7, the safety net), and the receipt names them.
 */
/** What a home write is about to publish: the caller records it before the file moves. */
export type StagedHomeWrite = { readonly sha256: string; readonly priorSha256: string | null };

function writeHomeFile(
  path: string,
  bytes: Uint8Array | string,
  opts: {
    expectSha256: string | null;
    blobRoot: StatePath;
    staged?: (write: StagedHomeWrite) => void;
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
      writeAtomic(path, next, true, () => opts.staged?.({ sha256, priorSha256: null }));
    } catch (error) {
      if (errno(error) !== "EEXIST") throw error;
      // The caller recorded the write in `staged`; a conflict result tells it to retract.
      const actual = readOrNull(path);
      return conflict(actual && sha256Hex(actual));
    }
    return { ok: true, sha256, priorSha256: null, priorBlob: null };
  }
  const prior = readOrNull(path);
  const priorSha256 = prior && sha256Hex(prior);
  if (!prior || priorSha256 !== opts.expectSha256) return conflict(priorSha256);
  const priorBlob = restBlob(opts.blobRoot, opts.expectSha256, prior);
  // ponytail: the compare above and the rename below are not one step. Two processes on this
  // machine can both pass the compare and the later rename wins; the loser's bytes are still in
  // the blob store. Ceiling: one machine, rare. A race across machines belongs to Drive, which
  // keeps both as revisions or a conflict copy. Take a lock file here if same-machine writers grow.
  const sha256 = sha256Hex(next);
  writeAtomic(path, next, false, () => opts.staged?.({ sha256, priorSha256 }));
  return { ok: true, sha256, priorSha256, priorBlob };
}

/**
 * Rest bytes in the content-addressed blob store, `<blobRoot>/sha256/<hash>`, and prove the copy:
 * it returns only when the blob reads back as these bytes, and throws otherwise. A caller removes
 * or overwrites the original only after this returned.
 */
function restBlob(blobRoot: StatePath, sha256: string, bytes: Uint8Array): StatePath {
  const blob = mintStatePath(join(blobRoot, "sha256", sha256));
  const rests = () => {
    const copy = readOrNull(blob);
    return copy !== null && sha256Hex(copy) === sha256;
  };
  // A whole blob is the same bytes already; a blob torn by an earlier crash is rewritten.
  if (!rests()) {
    changeState(blob, (prior) => (prior && sha256Hex(prior) === sha256 ? undefined : bytes));
    if (!rests())
      throw Error(`The copy at '${blob}' does not read back as the bytes it was given.`);
  }
  return blob;
}

export type StateRead<T> =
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

/** Absent and rejected bytes both use the default. Reading never changes a file. */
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
  // A bounded kind reads through the one bounded handle read, never the whole-file reader.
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

function decodeLines<T>(log: StoredLog<T>, bytes: Buffer): T[] {
  const values: T[] = [];
  for (const line of bytes.toString("utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      values.push(log.schema.parse(JSON.parse(line)));
    } catch {
      // An invalid line does not invalidate its neighbors.
    }
  }
  return values;
}

function readStoredLines<T>(log: StoredLog<T>) {
  const read = readState(log.path, (bytes) => {
    const values = decodeLines(log, bytes);
    if (!values.length && bytes.toString("utf8").trim()) throw Error("No current-format log rows");
    return values;
  });
  return read.kind === "ok" ? { kind: "ok" as const, values: read.value } : read;
}

/**
 * Append one line to an append-only log. A tail torn by a crash has no newline, and a plain append
 * would join the new line onto it and lose both; this closes the torn tail first, so appends
 * continue after a bad line.
 */
function appendStoredLine(path: string, line: string): string {
  ensureParent(path);
  const file = openSync(path, "a+");
  try {
    const size = fstatSync(file).size;
    const last = Buffer.alloc(1);
    const torn = size > 0 && readSync(file, last, 0, 1, size - 1) === 1 && last[0] !== 0x0a;
    // ponytail: one write call per line, as before; two processes appending at once can still
    // interleave on a network drive. These logs are machine state on a local disk.
    const text = `${torn ? "\n" : ""}${line}\n`;
    writeOpenFile(file, text, false);
    return text;
  } finally {
    closeSync(file);
  }
}

/**
 * The derived store (ADR 0037 rule 6): one flat folder of write-once files, `<key>.<sha256 of the
 * file's own bytes>`. The key names what the file was derived from, so a second person finds it;
 * the second half lets any reader prove the bytes are intact, not who wrote them.
 * `dir` is a project home's `Derived` folder, or the machine's `state\Derived` when there is none.
 */
/**
 * The file a key names, proven by its own hash. One whose name does not match its bytes is skipped
 * in either kind of folder.
 */
function readDerived<P extends HomePath | StatePath>(
  store: DerivedStore<P>,
  key: string,
): DerivedFile<P> | null {
  let names: string[];
  try {
    names = readdirSync(store.dir);
  } catch {
    return null;
  }
  for (const name of names.filter((name) => name.startsWith(`${key}.`)).sort()) {
    const path = store.path(name);
    if (store.machineState) {
      const read = readState(mintStatePath(path), (bytes) => {
        if (name !== derivedName(key, bytes)) throw Error("Its name does not match its bytes");
        return bytes;
      });
      if (read.kind === "ok") return { path, bytes: read.value };
    } else {
      try {
        const bytes = readOrNull(path);
        if (bytes && name === derivedName(key, bytes)) return { path, bytes };
      } catch {
        // An unreadable authored file is left in place.
      }
    }
  }
  return null;
}

/**
 * Write once through the write door: create-exclusive, so a second writer of the same name is a
 * no-op. When damaged bytes occupy the name, replace them. The authored-file write door
 * retains prior bytes for undo.
 */
function writeDerived<P extends HomePath | StatePath>(
  store: DerivedStore<P>,
  key: string,
  bytes: Uint8Array | string,
): P {
  const path = store.path(derivedName(key, bytes));
  const expected = sha256Hex(bytes);
  if (store.machineState) {
    changeState(mintStatePath(path), (current) =>
      current && sha256Hex(current) === expected ? undefined : bytes,
    );
    return path;
  }
  const made = writeHomeFile(path, bytes, { expectSha256: null, blobRoot: store.blobRoot });
  if (!made.ok && made.actualSha256 && made.actualSha256 !== expected)
    writeHomeFile(path, bytes, { expectSha256: made.actualSha256, blobRoot: store.blobRoot });
  return path;
}

/** Decode a kind-minted file. Authored files stay in place and return their refusal. */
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

/** Read small state files without blocking the host while a file is held. */
export async function readAsync<T>(file: StoredFile<T, "state">) {
  StoredFile.assert(file, ["state"]);
  const result = await readStateAsync(
    file.path,
    (bytes) => decodeStored(file, bytes),
    file.kind.onInvalid,
    file.kind.maxBytes,
  );
  return result.kind === "ok" ? result.value : result;
}

/** Authored files can live on a shared drive. Read their bytes without blocking the caller. */
export async function readHomeAsync<T>(file: StoredFile<T, "home">, signal?: AbortSignal) {
  StoredFile.assert(file, ["home"]);
  const { path } = file;
  for (let attempt = 0; ; attempt++) {
    let bytes: Buffer;
    try {
      bytes = await readFile(path, { signal });
    } catch (error) {
      signal?.throwIfAborted();
      if (errno(error) === "ENOENT") return { kind: "missing" } as const;
      if (attempt >= 3 || !TRANSIENT.has(errno(error)))
        return { kind: "kept", reason: message(error) } as const;
      await delay(25 * 2 ** attempt, undefined, { signal });
      continue;
    }
    signal?.throwIfAborted();
    try {
      return decodeStored(file, bytes);
    } catch (error) {
      return { kind: "kept", reason: message(error) } as const;
    }
  }
}

/** The one way to write into a home: a compare-and-swap on the hash the writer read (`null`: the file must not exist). */
export function writeHome<T>(
  file: StoredFile<T, "home">,
  bytes: Uint8Array | string,
  expectSha256: string | null,
  /**
   * Records the write after its bytes are staged and before they publish (ADR 0071 apply(file)).
   * The caller commits its record here and holds no transaction across this call; if publishing
   * then throws, the caller retracts what it recorded (`publishRecorded`).
   */
  staged?: (write: StagedHomeWrite) => void,
): HomeWrite {
  StoredFile.assert(file, ["home"]);
  return writeHomeFile(file.path, bytes, {
    expectSha256,
    blobRoot: file.machine.blobs,
    ...(staged && { staged }),
  });
}

const updating = new Set<StatePath>();

/** A synchronous state transaction never yields while allocating and publishing a write. */
export function serializeStateSync<A>(path: StatePath, work: () => A): A {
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
    // The write keeps the bound the read holds: a change that would cross it writes nothing.
    if (maxBytes !== undefined && Buffer.byteLength(next) > maxBytes)
      throw new StateOverLimit(path, maxBytes);
    writeAtomic(path, next);
  });
}

/** Read the actual bytes every time. Only a successful projection of identical content is reusable. */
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
    /** Publish the projection of the exact bytes the serialized owner confirmed it wrote. */
    committed(value: P, bytes: string, append = false): void {
      const hash = append ? cached?.hash : createHash("sha256");
      if (!hash) return;
      hash.update(bytes);
      cached = { hash, digest: hash.copy().digest("hex"), value };
    },
  };
}

/** Presence is the entire format of a cross-process marker. */
export function stateMarker(path: string) {
  const target = mintStatePath(path);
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

/** Publish complete state only if the path is absent, including across host processes. */
export function createState<T>(file: StoredFile<T, "state">, value: T): boolean {
  StoredFile.assert(file, ["state"]);
  try {
    writeAtomic(file.path, JSON.stringify(value), true);
    return true;
  } catch (error) {
    if (errno(error) === "EEXIST") return false;
    throw error;
  }
}

/** Apply the change to a fresh read. Returning the same value avoids an unnecessary write. */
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

/** A fence replacement must explicitly handle rejection from its own fresh read. */
export function updateFence<T, Output>(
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

/** Patch only supplied fields. Null clears an optional field and omission preserves it. */
export function patchState<T extends object>(
  file: StoredFile<T, "state">,
  patch: { [K in keyof T]?: T[K] | (undefined extends T[K] ? null : never) },
): T | undefined {
  return updateState(file, (current) => {
    if (!Object.keys(patch).length) return undefined;
    const next: Record<string, unknown> = { ...current };
    for (const [key, value] of Object.entries<unknown>(patch)) {
      if (value === null) delete next[key];
      else if (value !== undefined) next[key] = value;
    }
    return file.kind.schema.parse(next);
  });
}

/** Publish machine evidence under its content address. Valid distinct evidence is a conflict. */
export function publishStateArtifact(file: StoredFile<unknown, "state">, bytes: Buffer): void {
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

/** Live run evidence keeps the prior valid output on a successful overwrite. */
export function writeRunOutput<T>(file: StoredFile<T, "state">, bytes: Uint8Array | string): void {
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

export const readLines = readStoredLines;
export const appendStateLine = appendStoredLine;
export const appendLine = <T>(log: StoredLog<T>, value: T): void => {
  appendStateLine(log.path, JSON.stringify(value));
};

const removeFile = (path: string) => rmSync(path, { force: true });

/** The structured diagnostic timeline retains a bounded tail by design. */
export async function appendLinesBounded<T>(
  log: StoredLog<T>,
  values: readonly T[],
  maxLines: number,
): Promise<void> {
  if (!Number.isSafeInteger(maxLines) || maxLines < 1)
    throw Error("Log line limit must be positive");
  if (updating.has(log.path)) throw Error("Nested state update at " + log.path);
  updating.add(log.path);
  const temporary = temporaryPath(log.path);
  try {
    const prior =
      stateValue(await readStateAsync(log.path, (bytes) => decodeLines(log, bytes))) ?? [];
    const lines = [...prior, ...values].slice(-maxLines).map((value) => JSON.stringify(value));
    await mkdir(dirname(log.path), { recursive: true });
    await writeFile(temporary, lines.join("\n") + "\n", { flag: "wx" });
    await rename(temporary, log.path);
  } finally {
    updating.delete(log.path);
    await rm(temporary, { force: true });
  }
}
/** The file a key names in a derived folder, proven by its own hash; see `readDerived`. */
export const readDerivedIn = <P extends HomePath | StatePath>(
  dir: DerivedDir<P>,
  key: string,
): DerivedFile<P> | null => readDerived(derivedStoreOf(dir), key);
/** Write once into a derived folder; see `writeDerived`. */
export const writeDerivedIn = <P extends HomePath | StatePath>(
  dir: DerivedDir<P>,
  key: string,
  bytes: Uint8Array | string,
): DerivedFile<P> => ({
  path: writeDerived(derivedStoreOf(dir), key, bytes),
  bytes: Buffer.from(bytes),
});
/** Rest bytes in this machine's blob store, proven by reading them back. The one blob writer. */
export const rest = (
  machine: StateRoot,
  bytes: Uint8Array | string,
): { sha256: string; blob: StatePath } => {
  const sha256 = sha256Hex(bytes);
  return { sha256, blob: restBlob(machine.blobs, sha256, Buffer.from(bytes)) };
};
/** Read content-addressed evidence through the same state boundary. */
export const rested = (
  machine: StateRoot,
  sha256: string,
):
  | { kind: "ok"; bytes: Buffer }
  | { kind: "missing" }
  | { kind: "corrupt" }
  | Extract<StateRead<never>, { kind: "unavailable" }> => {
  if (!/^[0-9a-f]{64}$/.test(sha256)) return { kind: "corrupt" };
  let rejected = false;
  const read = readState<{ kind: "ok"; bytes: Buffer }>(
    mintStatePath(join(machine.blobs, "sha256", sha256)),
    (bytes) => {
      if (sha256Hex(bytes) !== sha256) {
        rejected = true;
        throw Error("Blob hash does not match its address");
      }
      return { kind: "ok", bytes };
    },
  );
  if (rejected) return { kind: "corrupt" };
  return read.kind === "ok" ? read.value : read;
};
