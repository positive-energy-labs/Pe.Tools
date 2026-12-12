import type { InputKind, InputLane, Truncation } from "@pe/host-contracts/agent";
import { Effect, Schema } from "effect";
import { canonicalJson, type NativeReadInput } from "./native-read.ts";
import { InvalidRead } from "./read-errors.ts";
import type { DoorFailure } from "./request-contracts.d.ts";

/**
 * Retired ADR 0031 input-recording/replay surface (replaced by `@pe/host-core/history`
 * `CheckpointHistory`). Kept as a minimal live-only pass-through until Wave 3/4 siblings retire
 * their imports (`session-inventory.ts`, `document-marks.ts`, `home-files.ts`, `builtin-inputs.ts`,
 * `host-program.ts`).
 */
export type RecordedInput =
  | { readonly kind: "resource"; readonly key: string; readonly args: string }
  | { readonly kind: "publication"; readonly key: string }
  | { readonly kind: "native"; readonly key: string; readonly args: string }
  | { readonly kind: "document"; readonly scope: string }
  | { readonly kind: "files"; readonly file: string }
  | { readonly kind: "marks"; readonly key: string; readonly frame: string | null }
  | {
      readonly kind: "work";
      readonly key: string;
      readonly view: "read" | "raw" | "view" | "feed";
    };

export interface ConsumerRecipe {
  readonly key: string;
  readonly input: unknown;
  readonly scope: string;
}

export interface Taking {
  readonly id: string;
  readonly input: RecordedInput;
  readonly scope: string;
}

export type TakingObserver = (taking: Taking) => Effect.Effect<void, DoorFailure>;

export interface RecordingReader {
  readonly identity: { readonly build: string; readonly catalog: string };
  readonly candidates: (identity: string) => readonly Taking[];
  readonly coverage: () => readonly InputKind[];
  readonly truncation: Truncation | null;
}

export interface RecordingWriter extends RecordingReader {
  readonly capture: {
    readonly begin: () => number | null;
    readonly truncated: () => Truncation | null;
    readonly stop: (
      at: number,
      reason: Truncation["reason"],
      source: Pick<Truncation, "site" | "op">,
    ) => Effect.Effect<void>;
  };
  readonly close: Effect.Effect<void>;
}

export type HostInputLane =
  | (Extract<InputLane<RecordingWriter>, { kind: "live" }> & {
      readonly captureSetup?: Truncation;
      readonly historyReader?: RecordingReader;
    })
  | Extract<InputLane<never>, { kind: "fixture" }>
  | (Extract<InputLane<RecordingReader>, { kind: "recording" }> & {
      readonly bindings?: ReadonlyMap<string, string>;
    });

const retired = (what: string) =>
  new InvalidRead({
    message: `ADR 0031 input replay is retired (${what}); use CheckpointHistory (?at=)`,
    status: 409,
    problem: "recording.retired",
  });

export const captureInput = <A, I>(
  _writer: RecordingWriter,
  _input: RecordedInput,
  _scope: string,
  _codec: Schema.Codec<A, I>,
  live: Effect.Effect<A, DoorFailure>,
  _observed?: TakingObserver,
  _op?: string,
): Effect.Effect<A, DoorFailure> => live;

export const replayInput = <A, I>(
  _reader: RecordingReader,
  input: RecordedInput,
  _scope: string,
  _codec: Schema.Codec<A, I>,
  _boundTakingId?: string,
): Effect.Effect<A, DoorFailure> => Effect.fail(retired(input.kind));

export const nativeInputIdentity = (request: NativeReadInput): Effect.Effect<string, InvalidRead> =>
  Schema.decodeUnknownEffect(Schema.Json)(request.input).pipe(
    Effect.map((args) =>
      canonicalJson({ kind: "native", key: request.key, args: canonicalJson(args) }),
    ),
    Effect.mapError(
      () =>
        new InvalidRead({
          message: "Native input is not JSON",
          status: 400,
          problem: "recording.input",
        }),
    ),
  );

export type Selection = { input: RecordedInput; scope: string; op?: string };
export type SelectRecorded<R = never> = <A, I>(
  selection: () => Selection,
  codec: Schema.Codec<A, I>,
  live: () => Effect.Effect<A, DoorFailure, R>,
) => Effect.Effect<A, DoorFailure, R>;

export const captureSelector =
  (_writer: RecordingWriter, _observed?: TakingObserver): SelectRecorded =>
  (_selection, _codec, live) =>
    live();

export const replaySelector =
  <R = never>(
    _reader: RecordingReader,
    _bindings?: ReadonlyMap<string, string>,
  ): SelectRecorded<R> =>
  (selection) =>
    Effect.fail(retired(selection().input.kind));
