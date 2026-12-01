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
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { mkdir, writeFile, rename, rm } from "node:fs/promises";
import { z } from "zod";
import {
  derivedStoreOf,
  sha256Hex,
  derivedName,
  type HomeWrite,
  type DerivedStore,
} from "./store-values.ts";
export { sha256Hex, derivedKey, derivedName, type HomeWrite } from "./store-values.ts";
import { mintStatePath } from "./store-paths.ts";
import { GeneratedFile, StoredFile } from "./kinds.ts";
import type {
  At,
  HomePath,
  StateRoot,
  StatePath,
  Stored,
  StoredLog,
  DerivedDir,
  DerivedFile,
} from "./kinds.ts";

const errno = (error: unknown) => (error as NodeJS.ErrnoException).code ?? "";
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
/** Windows refuses a rename while a scanner or the indexer holds the target; the hold ends in milliseconds. */
const TRANSIENT = new Set(["EPERM", "EBUSY", "EACCES"]);
const pause = (ms: number) => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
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

/**
 * Machine state, no compare: a temp file in the same directory, then a rename over the target. A
 * reader sees the old bytes or the new ones, never a torn file. Creates the parent directory.
 */
function writeAtomic(path: string, bytes: Uint8Array | string): void {
  ensureParent(path);
  // A random name keeps two writers from tearing one temp file; a failed write removes its own.
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    const file = openSync(temporary, "wx", 0o600);
    try {
      writeFileSync(file, bytes);
      try {
        fsyncSync(file);
      } catch {
        // Best effort: a synced drive may refuse a flush, and the rename is still atomic.
      }
    } finally {
      closeSync(file);
    }
    for (let attempt = 0; ; attempt++) {
      try {
        return renameSync(temporary, path);
      } catch (error) {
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
function writeHomeFile(
  path: string,
  bytes: Uint8Array | string,
  opts: { expectSha256: string | null; blobRoot: StatePath },
): HomeWrite {
  const next = Buffer.from(bytes);
  const conflict = (actualSha256: string | null): HomeWrite => ({
    ok: false,
    kind: "conflict",
    actualSha256,
  });
  if (opts.expectSha256 === null) {
    ensureParent(path);
    try {
      // ponytail: exclusive create straight onto the target, because a synced drive has no hard
      // link to publish a temp file with. A crash mid-write leaves a torn file, which the keep
      // policy then lists as "can't read, kept". Publish by link if homes ever sit on NTFS only.
      writeFileSync(path, next, { flag: "wx" });
    } catch (error) {
      if (errno(error) !== "EEXIST") throw error;
      const actual = readOrNull(path);
      return conflict(actual && sha256Hex(actual));
    }
    return { ok: true, sha256: sha256Hex(next), priorSha256: null, priorBlob: null };
  }
  const prior = readOrNull(path);
  const priorSha256 = prior && sha256Hex(prior);
  if (!prior || priorSha256 !== opts.expectSha256) return conflict(priorSha256);
  const priorBlob = restBlob(opts.blobRoot, opts.expectSha256, prior);
  // ponytail: the compare above and the rename below are not one step. Two processes on this
  // machine can both pass the compare and the later rename wins; the loser's bytes are still in
  // the blob store. Ceiling: one machine, rare. A race across machines belongs to Drive, which
  // keeps both as revisions or a conflict copy. Take a lock file here if same-machine writers grow.
  writeAtomic(path, next);
  return { ok: true, sha256: sha256Hex(next), priorSha256, priorBlob };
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
    writeAtomic(blob, bytes);
    if (!rests())
      throw Error(`The copy at '${blob}' does not read back as the bytes it was given.`);
  }
  return blob;
}

type StateReset<T> = () => { readonly bytes?: Uint8Array | string; readonly value: T };

// A held file may be observed on every poll. Report the episode once until it can be read or reset.
const failedResets = new Set<StatePath>();
export function resetState(path: StatePath, reason: string, bytes?: Uint8Array | string): void {
  const alreadyReported = failedResets.has(path);
  try {
    if (bytes === undefined) removeFile(path);
    else writeAtomic(path, bytes);
    failedResets.delete(path);
  } catch (error) {
    failedResets.add(path);
    reason += `; reset failed (${errno(error) || "I/O error"})`;
  }
  if (!alreadyReported)
    console.warn(`Reset saved state ${path}: ${reason.replace(/\s+/g, " ").slice(0, 500)}`);
}

/** Machine state has one read boundary. A refused file is replaced with the kind's empty state. */
export function readState<T>(
  path: StatePath,
  decode: (bytes: Buffer) => T,
  empty?: StateReset<T>,
): T | undefined {
  try {
    const bytes = readOrNull(path);
    const value = bytes === null ? undefined : decode(bytes);
    failedResets.delete(path);
    return value;
  } catch (error) {
    const replacement = empty?.();
    // JSON syntax errors can contain source bytes, and auth state travels through this boundary.
    const reason = error instanceof SyntaxError ? "Invalid JSON" : errno(error) || message(error);
    resetState(path, reason, replacement?.bytes);
    return replacement?.value;
  }
}

/** Explicit removal of an optional state value. */
export const removeState = (path: StatePath): void => removeFile(path);

function decodeStored<T>(file: StoredFile<T, At>, bytes: Buffer) {
  const text = bytes.toString("utf8").replace(/^\uFEFF/, "");
  const parsed = file.kind.schema.safeParse((file.kind.parse ?? JSON.parse)(text));
  if (!parsed.success) throw Error(z.prettifyError(parsed.error));
  return { kind: "ok", value: parsed.data, sha256: sha256Hex(bytes) } as const;
}

function readStoredLines<T>(log: StoredLog<T>) {
  const decode = (bytes: Buffer) => ({
    kind: "ok" as const,
    values: bytes
      .toString("utf8")
      .split("\n")
      .filter((line) => line.trim())
      .map((line) => log.schema.parse(JSON.parse(line))),
  });
  return (
    readState(log.path, decode, () => ({
      bytes: "",
      value: { kind: "ok" as const, values: [] },
    })) ?? { kind: "missing" as const }
  );
}

/**
 * Append one line to an append-only log. A tail torn by a crash has no newline, and a plain append
 * would join the new line onto it and lose both; this closes the torn tail first, so appends
 * continue after a bad line.
 */
function appendStoredLine(path: string, line: string): void {
  ensureParent(path);
  const file = openSync(path, "a+");
  try {
    const size = fstatSync(file).size;
    const last = Buffer.alloc(1);
    const torn = size > 0 && readSync(file, last, 0, 1, size - 1) === 1 && last[0] !== 0x0a;
    // ponytail: one write call per line, as before; two processes appending at once can still
    // interleave on a network drive. These logs are machine state on a local disk.
    writeFileSync(file, `${torn ? "\n" : ""}${line}\n`);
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
 * and is removed from machine state. In a home it stays because another person can be writing it.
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
      const bytes = readState(mintStatePath(path), (bytes) => {
        if (name !== derivedName(key, bytes)) throw Error("Its name does not match its bytes");
        return bytes;
      });
      if (bytes) return { path, bytes };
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
  const made = writeHomeFile(path, bytes, { expectSha256: null, blobRoot: store.blobRoot });
  if (!made.ok && made.actualSha256 && made.actualSha256 !== sha256Hex(bytes)) {
    if (store.machineState) writeAtomic(path, bytes);
    else writeHomeFile(path, bytes, { expectSha256: made.actualSha256, blobRoot: store.blobRoot });
  }
  return path;
}

/** Decode a kind-minted file. Authored files stay in place and return their refusal. */
export function read<T>(file: StoredFile<T, "state">): Exclude<Stored<T>, { kind: "kept" }>;
export function read<T>(file: StoredFile<T, At>): Stored<T>;
export function read<T>(file: StoredFile<T, At>): Stored<T> {
  StoredFile.assert(file);
  const decode = (bytes: Buffer) => decodeStored(file, bytes);
  if (file.kind.at === "state") {
    const { empty } = file.kind;
    return (
      readState(
        mintStatePath(file.path),
        decode,
        empty &&
          (() => {
            const value = empty();
            const bytes = JSON.stringify(value);
            return { bytes, value: { kind: "ok", value, sha256: sha256Hex(bytes) } };
          }),
      ) ?? { kind: "missing" }
    );
  }
  try {
    const bytes = readOrNull(file.path);
    return bytes ? decode(bytes) : { kind: "missing" };
  } catch (error) {
    return { kind: "kept", reason: message(error) };
  }
}

/** The one way to write into a home: a compare-and-swap on the hash the writer read (`null`: the file must not exist). */
export function writeHome<T>(
  file: StoredFile<T, "home">,
  bytes: Uint8Array | string,
  expectSha256: string | null,
): HomeWrite {
  StoredFile.assert(file, ["home"]);
  return writeHomeFile(file.path, bytes, { expectSha256, blobRoot: file.machine.blobs });
}

/** Write machine state atomically. */
export function writeState<T>(file: StoredFile<T, "state">, bytes: Uint8Array | string): void {
  StoredFile.assert(file, ["state"]);
  writeAtomic(file.path, bytes);
}

const checkedAppendLogs = new Set<StatePath>();
export const readLines = readStoredLines;
export const appendLine = <T>(log: StoredLog<T>, value: T): void => {
  // Establish the current format before the first append, so a later read cannot discard
  // a successful new entry together with a damaged or retired file from a previous process.
  if (!checkedAppendLogs.has(log.path)) readStoredLines(log);
  appendStoredLine(log.path, JSON.stringify(value));
  checkedAppendLogs.add(log.path);
};

const removeFile = (path: string) => rmSync(path, { force: true });

/** Callers serialize batches. Replace the bounded diagnostic tail atomically. */
export async function appendLinesBounded<T>(
  log: StoredLog<T>,
  values: readonly T[],
  maxLines: number,
): Promise<void> {
  if (!Number.isSafeInteger(maxLines) || maxLines < 1)
    throw Error("Log line limit must be positive");
  const prior = readStoredLines(log);
  const lines = [...(prior.kind === "ok" ? prior.values : []), ...values]
    .slice(-maxLines)
    .map((value) => JSON.stringify(value));
  await mkdir(dirname(log.path), { recursive: true });
  const temporary = `${log.path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${lines.join("\n")}\n`);
    await rename(temporary, log.path);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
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
function refuseDerivedPath<P extends HomePath | StatePath>(
  store: DerivedStore<P>,
  path: P,
  reason: string,
): void {
  if (store.machineState) resetState(mintStatePath(path), reason);
}
export const refuseDerived = (dir: DerivedDir, file: DerivedFile, reason: string): void =>
  refuseDerivedPath(derivedStoreOf(dir), file.path, reason);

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
): { kind: "ok"; bytes: Buffer } | { kind: "missing" } | { kind: "corrupt" } => {
  if (!/^[0-9a-f]{64}$/.test(sha256)) return { kind: "corrupt" };
  return (
    readState<{ kind: "ok"; bytes: Buffer } | { kind: "corrupt" }>(
      mintStatePath(join(machine.blobs, "sha256", sha256)),
      (bytes) => {
        if (sha256Hex(bytes) !== sha256) throw Error("Blob hash does not match its address");
        return { kind: "ok", bytes };
      },
      () => ({ value: { kind: "corrupt" } }),
    ) ?? { kind: "missing" }
  );
};
