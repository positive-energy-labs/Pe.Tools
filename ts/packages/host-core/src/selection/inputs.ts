/**
 * The Effect stamper's leaf spelling. A Work input is identified by `(key, revision, content SHA)`,
 * where the content is the bare document's JSON bytes: the same bytes a History point persists, so a
 * consumed revision and a captured revision with equal content share one retained blob.
 */
import type { WorkKey } from "@pe/host-contracts/agent";
import type { ConsumedInput } from "../services.ts";
import { sha256Hex } from "../sha256.ts";

const textEncoder = new TextEncoder();

/** The retained bytes of one bare Work document. */
export const workContentBytes = (doc: unknown): Uint8Array => {
  const text = JSON.stringify(doc);
  if (text === undefined) throw new TypeError("Work document is not JSON-serializable");
  return textEncoder.encode(text);
};

export const workInput = (key: WorkKey, revision: number, doc: unknown): ConsumedInput => {
  const bytes = workContentBytes(doc);
  return {
    ref: { key, revision, sha256: sha256Hex(bytes), sizeBytes: bytes.byteLength },
    bytes,
  };
};
