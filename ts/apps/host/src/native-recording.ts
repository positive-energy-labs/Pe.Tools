import type { StateDirectory } from "@pe/host-contracts/storage-types";
import type { RecordingReader, RecordingWriter } from "@pe/host-internal/input-recording";
import { InvalidRead } from "@pe/host-internal/read-errors";
import { Effect } from "effect";

/**
 * Retired ADR 0031 bundle reader/writer (replaced by `@pe/host-core/history` `CheckpointHistory`).
 * Retained solely so `host-program.ts` (owned by Wave 4) compiles without cross-slice edits.
 */
export const nativeCatalogIdentity = (): string => "checkpoint-history";

const retired = () =>
  new InvalidRead({
    message: "ADR 0031 input recording bundles are retired; History uses CheckpointHistory",
    status: 409,
    problem: "recording.retired",
  });

export const openRecordingReader = (
  _directory: string,
  _identity: { readonly build: string; readonly catalog: string },
  _bounds?: { readonly maxBytes: number; readonly maxTakings: number },
): Effect.Effect<RecordingReader, InvalidRead> => Effect.fail(retired());

export const openRecordingWriter = (
  _storage: StateDirectory,
  _identity: { readonly build: string; readonly catalog: string },
  _bounds?: { readonly maxBytes: number; readonly maxTakings: number },
): Effect.Effect<RecordingWriter, InvalidRead> => Effect.fail(retired());
