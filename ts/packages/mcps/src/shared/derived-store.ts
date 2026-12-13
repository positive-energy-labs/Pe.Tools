import { productPathNames } from "@pe/host-contracts/contracts";
import { appendStateLine, readState, sha256Hex, under } from "@pe/host-contracts/node/kinds";
import { stateTree } from "@pe/host-contracts/node/service-identity";
import { changeState, readOrNull, writeHomeFile } from "@pe/host-contracts/node/store";
import type {
  HomePath,
  HomeRoot,
  StatePath,
  StateRoot,
  StoredLog,
} from "@pe/host-contracts/storage-types";
import { mintHomePath, mintStatePath } from "@pe/host-contracts/store-paths";
import { readdirSync } from "node:fs";

/** A derived folder is the one place that is a home for one caller and state for another. */
export type DerivedDir<P extends HomePath | StatePath = HomePath | StatePath> = {
  readonly path: P;
  readonly machine: StateRoot;
  readonly file: (name: string) => P;
};

/** What a derived file is derived from: the source bytes and the producer's identity, options included. */
export const derivedKey = (source: Uint8Array | string, producer: string) =>
  sha256Hex(`${sha256Hex(source)}
${producer}`);

const derivedName = (key: string, bytes: Uint8Array | string) => `${key}.${sha256Hex(bytes)}`;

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
export function readDerivedIn<P extends HomePath | StatePath>(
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
export function writeDerivedIn<P extends HomePath | StatePath>(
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
    return { path, bytes: Buffer.from(bytes) };
  }
  const made = writeHomeFile(path, bytes, { expectSha256: null, blobRoot: dir.machine.blobs });
  if (!made.ok && made.actualSha256 && made.actualSha256 !== expected)
    writeHomeFile(path, bytes, { expectSha256: made.actualSha256, blobRoot: dir.machine.blobs });
  return { path, bytes: Buffer.from(bytes) };
}

export const appendLine = <T>(log: StoredLog<T>, value: T): void => {
  appendStateLine(log.path, JSON.stringify(value));
};

type DerivedFile<P extends HomePath | StatePath = HomePath | StatePath> = {
  readonly path: P;
  readonly bytes: Buffer;
};
const derivedDir = <P extends HomePath | StatePath>(
  path: P,
  machine: StateRoot,
  mint: (path: string) => P,
): DerivedDir<P> => ({ path, machine, file: (name) => mint(under(path, [name])) });
/** The Derived folder of a project home, or this machine's state. */
function derivedIn(root: HomeRoot): DerivedDir<HomePath>;
function derivedIn(root: StateRoot): DerivedDir<StatePath>;
function derivedIn(root: HomeRoot | StateRoot): DerivedDir;
function derivedIn(root: HomeRoot | StateRoot): DerivedDir {
  return "machine" in root
    ? derivedDir(
        mintHomePath(under(root.root, [productPathNames.derivedDirectoryName])),
        root.machine,
        mintHomePath,
      )
    : derivedDir(root.derived, root, mintStatePath);
}

/**
 * The derived store (ADR 0037 rule 6): the `Derived` folder of the project home the caller names
 * (resolved from its target document's pointer, ADR 0064), so every person on that project finds
 * the same files; with none, this machine's `state\Derived`. Never the user home, never a temp folder.
 */
export function derivedFor(root: string, project: string | null): DerivedDir {
  const tree = stateTree(root);
  return derivedIn(project ? tree.home({ root: project, tier: "project" }) : tree);
}
