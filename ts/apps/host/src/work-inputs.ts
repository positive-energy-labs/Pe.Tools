import type { InputConsumption } from "@pe/host-internal/input-occurrence";
import type {
  RecordingReader,
  RecordingWriter,
  TakingObserver,
} from "@pe/host-internal/input-recording";
import { InvalidRead } from "@pe/host-internal/read-errors";
import type { DoorFailure } from "@pe/host-internal/request-contracts";
import type { WorkReadCapture, WorkReadContext, WorkReadSource } from "@pe/runtime";
import type { Effect } from "effect";

/** The composition's captured Effect edge for Work reads (used by `reads/inputs.ts`). */
export type WorkInputRunner = <A>(effect: Effect.Effect<A, DoorFailure>) => Promise<A>;

const retired = () =>
  new InvalidRead({
    message: "ADR 0031 recorded Work replay is retired; use CheckpointHistory (?at=)",
    status: 409,
    problem: "recording.retired",
  });

export const workReadContext = (
  _consumption: InputConsumption,
  _run: WorkInputRunner,
): WorkReadContext => ({
  begin: () => ({ ok: true, carriage: undefined }),
});

export const recordedWorkSource = (_reader: RecordingReader): WorkReadSource => ({
  begin: () => ({ ok: false, error: retired() }),
  read: () => Promise.reject(retired()),
  feed: () => Promise.reject(retired()),
});

export const capturedWorkReads = (
  _writer: RecordingWriter,
  _latchRun: WorkInputRunner,
  _observed?: TakingObserver,
): WorkReadCapture => ({
  begin: () => ({ ok: true, carriage: undefined }),
  read: () => Promise.resolve(),
  feed: () => Promise.resolve(),
  readFailed: () => Promise.resolve(),
  feedFailed: () => Promise.resolve(),
  stop: () => Promise.resolve(),
});
