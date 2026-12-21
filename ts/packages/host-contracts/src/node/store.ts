import type { At, HomePath, HomeRoot, StatePath, StateRoot, Stored } from "../storage-types.ts";
import { sha256Hex } from "./store-values.ts";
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
import { randomUUID } from "node:crypto";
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
import { assertStoredFile, type StoredFile } from "./kinds.ts";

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
/** Windows refuses a rename while a scanner or the indexer holds the target; the hold ends in milliseconds. */
const TRANSIENT = new Set(["EPERM", "EBUSY", "EACCES"]);
const pause = (ms: number) => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const temporaryPath = (path: string) => path + "." + randomUUID() + ".tmp";
const ensureParent = (path: string) => mkdirSync(dirname(path), { recursive: true });

/** The file's bytes, or null when it is missing. A passing hold is waited out, as a rename is. */
const readOrNull = (path: string): Buffer | null => {
  for (let attempt = 0; ; attempt++)
    try {
      return readFileSync(path);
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
function writeAtomic(path: string, bytes: Uint8Array | string, exclusive = false): void {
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

/**
 * The one way to write into a home (ADR 0037 rule 5): a compare-and-swap on SHA-256.
 * `expectSha256: null` means the file must not exist. When `blobRoot` is supplied, the prior bytes
 * are rested at `<blobRoot>/sha256/<hash>` on this machine before an overwrite (rule 7, the safety
 * net) and returned in `priorBlob`; callers that already rested prior bytes in `BlobStore` (such as
 * `HomesService`) omit `blobRoot` (`restPrior: false`) to avoid duplicating the rest.
 */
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
  // ponytail: the compare above and the rename below are not one step. Two processes on this
  // machine can both pass the compare and the later rename wins; the loser's bytes are still in
  // the blob store. Ceiling: one machine, rare. A race across machines belongs to Drive, which
  // keeps both as revisions or a conflict copy. Take a lock file here if same-machine writers grow.
  const sha256 = sha256Hex(next);
  writeAtomic(path, next, false);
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

/** Absent and rejected bytes both use the default. Reading never changes a file. */
export function readState<T>(
  path: StatePath,
  decode: (bytes: Buffer) => T,
  onInvalid: "discard" | "keep" | "fence" = "discard",
): StateRead<T> {
  let bytes: Buffer | null;
  try {
    bytes = readOrNull(path);
  } catch (error) {
    return unavailable(path, error);
  }
  return decodeState(path, bytes, decode, onInvalid);
}

export async function readStateAsync<T>(
  file: string,
  decode: (bytes: Buffer) => T,
  onInvalid: "discard" | "keep" | "fence" = "discard",
): Promise<StateRead<T>> {
  const path = mintStatePath(file);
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

/** Decode a kind-minted file. Authored files stay in place and return their refusal. */
export function read<T>(
  file: StoredFile<T, "state">,
): Exclude<Stored<T>, { kind: "kept" }> | Extract<StateRead<T>, { kind: "unavailable" }>;
export function read<T>(file: StoredFile<T, "home">): Stored<T>;
export function read<T>(
  file: StoredFile<T, At>,
): Stored<T> | Extract<StateRead<T>, { kind: "unavailable" }> {
  assertStoredFile(file);
  const decode = (bytes: Buffer) => decodeStored(file, bytes);
  if (file.kind.at === "state") {
    const result = readState(mintStatePath(file.path), decode, file.kind.onInvalid);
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

/** A synchronous state transaction never yields while allocating and publishing a write. */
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
) {
  serializeStateSync(path, () => {
    let bytes: Buffer | null;
    try {
      bytes = readOrNull(path);
    } catch (error) {
      throw new StateUnavailable(path, error);
    }
    const next = change(bytes);
    if (next !== undefined) writeAtomic(path, next);
  });
}

/** Read the actual bytes every time. Only a successful projection of identical content is reusable. */
export function createStateCache<T, P>(file: StoredFile<T, "state">, project: (value: T) => P) {
  assertStoredFile(file, "state");
  const { path, kind } = file;
  let cached: { digest: string; value: P } | undefined;
  const decode = (bytes: Buffer) => {
    const digest = sha256Hex(bytes);
    return cached?.digest === digest ? cached : { digest, raw: decodeStoredValue(file, bytes) };
  };
  const finish = (found: StateRead<ReturnType<typeof decode>>): StateRead<P> => {
    if (found.kind !== "ok") {
      cached = undefined;
      return found;
    }
    const entry = found.value;
    try {
      cached = "raw" in entry ? { digest: entry.digest, value: project(entry.raw) } : entry;
      return { kind: "ok", value: cached.value };
    } catch (error) {
      cached = undefined;
      return unavailable(path, error);
    }
  };
  return {
    read: () => finish(readState(path, decode, kind.onInvalid)),
    readAsync: async () => finish(await readStateAsync(path, decode, kind.onInvalid)),
    /** Only the serialized owner can confirm a commit of these exact bytes. */
    committed(value: P, bytes: string) {
      cached = { digest: sha256Hex(bytes), value };
    },
  };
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
  assertStoredFile(file, "state");
  let next!: Output;
  changeState(file.path, (bytes) => {
    const read = decodeState(
      file.path,
      bytes,
      (raw) => decodeStoredValue(file, raw),
      file.kind.onInvalid,
    );
    const value = stateValue(read);
    const current = read.kind === "missing" ? file.kind.empty?.() : value;
    next = change(current);
    return next === undefined || (read.kind === "ok" && Object.is(next, current))
      ? undefined
      : encode(next);
  });
  return next;
}
export const appendStateLine = appendStoredLine;

const removeFile = (path: string) => rmSync(path, { force: true });

/**
 * The one way to write into a home: a compare-and-swap on the hash the writer read (`null`: the
 * file must not exist). Pass `{ restPrior: false }` only when the caller has already rested the
 * prior bytes durably in `BlobStore` (e.g. `HomesService`).
 */
function writeHome<T>(
  file: StoredFile<T, "home">,
  bytes: Uint8Array | string,
  expectSha256: string | null,
  options?: { readonly restPrior?: boolean },
): HomeWrite {
  assertStoredFile(file, "home");
  return writeHomeFile(file.path, bytes, {
    expectSha256,
    ...(options?.restPrior === false ? {} : { blobRoot: file.machine.blobs }),
  });
}

/** Presence is the entire format of a cross-process marker. */
function stateMarker(file: StoredFile<string, "state">) {
  assertStoredFile(file, "state");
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

/** A fence replacement must explicitly handle rejection from its own fresh read. */
function updateFence<T, Output>(
  file: StoredFile<T, "state">,
  change: (current: StateRead<T>) => Output,
  encode: (value: Output) => Uint8Array | string = JSON.stringify,
): void {
  assertStoredFile(file, "state");
  if (file.kind.onInvalid !== "fence") throw Error("Expected a replay fence");
  changeState(file.path, (bytes) =>
    encode(change(decodeState(file.path, bytes, (raw) => decodeStoredValue(file, raw), "fence"))),
  );
}

/** Live run evidence keeps the prior valid output on a successful overwrite. */
function writeRunOutput<T>(file: StoredFile<T, "state">, bytes: Uint8Array | string): void {
  assertStoredFile(file, "state");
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

/** Rest bytes in this machine's blob store, proven by reading them back. The one blob writer. */
const rest = (
  machine: StateRoot,
  bytes: Uint8Array | string,
): { sha256: string; blob: StatePath } => {
  const sha256 = sha256Hex(bytes);
  return { sha256, blob: restBlob(machine.blobs, sha256, Buffer.from(bytes)) };
};

/** Publish machine evidence under its content address. Valid distinct evidence is a conflict. */
function publishStateArtifact(file: StoredFile<unknown, "state">, bytes: Buffer): void {
  assertStoredFile(file, "state");
  const hash = sha256Hex(bytes);
  const name = basename(file.path);
  const exactAddress = name.startsWith(hash + ".");
  if (!exactAddress && /^[0-9a-f]{64}\./.test(name))
    throw Error("Artifact hash does not match its address");
  changeState(file.path, (prior) => {
    if (!prior) {
      try {
        writeAtomic(file.path, bytes, true);
        return;
      } catch (error) {
        if (errno(error) !== "EEXIST") throw error;
        prior = readOrNull(file.path);
        if (!prior) throw error;
      }
    }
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

/**
 * The file a key names, proven by its own hash. One whose name does not match its bytes is skipped
 * in either kind of folder.
 */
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

/** Kind-bound writes and content-addressed storage share the same preservation rules. */
export const storedFiles = {
  writeHome,
  stateMarker,
  updateFence,
  writeRunOutput,
  publishArtifact: publishStateArtifact,
  rest,
  derived: derivedFiles,
};
