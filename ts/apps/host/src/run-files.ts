import { readState, stateKind, updateState, type StoredFile } from "@pe/host-contracts/node/kinds";
import type { StoredLog } from "@pe/host-contracts/storage-types";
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

/** Native evidence and host output share this tree and preserve prior bytes on replacement. */
export const runFileKind = stateKind({
  schema: z.string(),
  parse: (text) => text,
  place: (_run: string, _parts: readonly string[]) => "Run output",
  segments: (run: string, parts: readonly string[]) => [run, ...parts],
});
