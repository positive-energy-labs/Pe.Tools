import {
  readState,
  sha256Hex,
  stateKind,
  stateValue,
  StoredFile,
  updateState,
  type StateRead,
} from "@pe/host-contracts/node/kinds";
import {
  changeState,
  decodeState,
  decodeStored,
  removeFile,
  restBlob,
  writeHomeFile,
} from "@pe/host-contracts/node/store";
import type { HomeWrite, StatePath, StateRoot, StoredLog } from "@pe/host-contracts/storage-types";
import { mintStatePath } from "@pe/host-contracts/store-paths";
import { statSync } from "node:fs";
import { z } from "zod";

/** Drop only unpublished staging files produced by the atomic state writer. */
export const isStateTemporary = (name: string) =>
  /^.+\.[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\.tmp$/.test(name);

export function readLines<T>(log: StoredLog<T>) {
  const read = readState(log.path, (bytes) => {
    const values: T[] = [];
    const text = bytes.toString("utf8");
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        values.push(log.schema.parse(JSON.parse(line)));
      } catch {
        // An invalid line does not invalidate its neighbors.
      }
    }
    if (!values.length && text.trim()) throw Error("No current-format log rows");
    return values;
  });
  return read.kind === "ok" ? { kind: "ok" as const, values: read.value } : read;
}

/**
 * The one way to write into a home: a compare-and-swap on the hash the writer read (`null`: the
 * file must not exist). Pass `{ restPrior: false }` only when the caller has already rested the
 * prior bytes durably in `BlobStore` (e.g. `HomesService`).
 */
export function writeHome<T>(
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

/** Rest bytes in this machine's blob store, proven by reading them back. The one blob writer. */
export const rest = (
  machine: StateRoot,
  bytes: Uint8Array | string,
): { sha256: string; blob: StatePath } => {
  const sha256 = sha256Hex(bytes);
  return { sha256, blob: restBlob(machine.blobs, sha256, Buffer.from(bytes)) };
};

/** Native evidence and host output share this tree and preserve prior bytes on replacement. */
export const runFileKind = stateKind({
  schema: z.string(),
  parse: (text) => text,
  place: (_run: string, _parts: readonly string[]) => "Run output",
  segments: (run: string, parts: readonly string[]) => [run, ...parts],
});
