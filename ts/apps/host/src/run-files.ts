import { readState, stateKind, updateState, type StoredFile } from "@pe/host-contracts/node/kinds";
import type { StoredLog } from "@pe/host-contracts/storage-types";
import { z } from "zod";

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
      } catch {}
    }
    if (!values.length && text.trim()) throw Error("No current-format log rows");
    return values;
  });
  return read.kind === "ok" ? { kind: "ok" as const, values: read.value } : read;
}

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

export const runFileKind = stateKind({
  schema: z.string(),
  parse: (text) => text,
  place: (_run: string, _parts: readonly string[]) => "Run output",
  segments: (run: string, parts: readonly string[]) => [run, ...parts],
});
