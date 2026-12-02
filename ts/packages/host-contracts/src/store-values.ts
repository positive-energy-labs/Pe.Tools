/** Pure stored-value contracts and content identity; I/O stays in store.ts. */
import { createHash } from "node:crypto";
import type { DerivedDir } from "./kinds.ts";
import type { HomePath, StatePath } from "./store-paths.ts";

export const sha256Hex = (bytes: Uint8Array | string) =>
  createHash("sha256").update(bytes).digest("hex");

export type HomeWrite =
  | { ok: true; sha256: string; priorSha256: string | null; priorBlob: string | null }
  | { ok: false; kind: "conflict"; actualSha256: string | null };

/** What a derived file is derived from: the source bytes and the producer's identity, options included. */
export const derivedKey = (source: Uint8Array | string, producer: string) =>
  sha256Hex(`${sha256Hex(source)}
${producer}`);
export const derivedName = (key: string, bytes: Uint8Array | string) =>
  `${key}.${sha256Hex(bytes)}`;

export type DerivedStore<P extends HomePath | StatePath> = {
  dir: P;
  path: (name: string) => P;
  blobRoot: StatePath;
  machineState: boolean;
};

export const derivedStoreOf = <P extends HomePath | StatePath>(
  dir: DerivedDir<P>,
): DerivedStore<P> => ({
  dir: dir.path,
  path: dir.file,
  blobRoot: dir.machine.blobs,
  machineState: dir.path === dir.machine.derived,
});
