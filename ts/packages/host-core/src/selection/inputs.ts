/**
 * The Effect stamper's leaf spellings. A Work input is identified by `(key, revision, content SHA)`,
 * where the content is the bare document's JSON bytes: the same bytes a History point persists, so a
 * consumed revision and a captured revision with equal content share one retained blob.
 */
import type { WorkKey } from "@pe/host-contracts/agent";
import type { ObservationInputRef } from "./schema.ts";
import { Effect, Option } from "effect";
import { FeedDeps, type ConsumedInput } from "../services.ts";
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
    kind: "work",
    ref: { key, revision, sha256: sha256Hex(bytes), sizeBytes: bytes.byteLength },
    bytes,
  };
};

/**
 * Stamp an observation an answer consumed when it runs inside a `ReadDoor` evaluation. Outside one
 * (a `/call` door) there is no answer to freeze, so there is nothing to stamp.
 */
export const stampObservation = (ref: ObservationInputRef): Effect.Effect<void> =>
  Effect.flatMap(Effect.serviceOption(FeedDeps), (deps) =>
    Option.isSome(deps) ? deps.value.consume({ kind: "observation", ref }) : Effect.void,
  );
