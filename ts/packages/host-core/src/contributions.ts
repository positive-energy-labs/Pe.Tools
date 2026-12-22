import { Context, Effect, Layer, Schema } from "effect";
import type { Sha256 } from "./ports.ts";

export { HostContributions, type RouteContribution, type StepContribution } from "./ports.ts";

export type RhvacOp = "open" | "assemblies" | "sync" | "launch" | "list" | "takeoff";
export interface RhvacRequest {
  readonly op: RhvacOp;
  readonly input: unknown;
  readonly expectedVersion?: string;
}
export class RhvacError extends Schema.TaggedError<RhvacError>()("RhvacError", {
  op: Schema.Literals(["open", "assemblies", "sync", "launch", "list", "takeoff"]),
  code: Schema.Literals(["unavailable", "invalid", "not-found", "timeout", "failed"]),
  message: Schema.String,
}) {}
export class RhvacRunner extends Context.Service<
  RhvacRunner,
  {
    readonly run: (request: RhvacRequest) => Effect.Effect<unknown, RhvacError>;
  }
>()("pe/RhvacRunner") {
  static readonly unavailable = Layer.succeed(RhvacRunner, {
    run: ({ op }) =>
      Effect.fail(
        new RhvacError({
          op,
          code: "unavailable",
          message: "RHVAC runs only on the desktop host's 32-bit Jet lane.",
        }),
      ),
  });
}

export interface SpaceRunnerChunk {
  readonly sha256: string;
  readonly bytes: Uint8Array;
}

export interface SpaceRunnerRequest {
  readonly request: unknown;
  readonly chunks: ReadonlyArray<SpaceRunnerChunk>;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export class SpaceRunnerError extends Schema.TaggedError<SpaceRunnerError>()("SpaceRunnerError", {
  code: Schema.Literals(["unavailable", "invalid", "timeout", "cancelled", "failed"]),
  message: Schema.String,
  stderr: Schema.optional(Schema.String),
  exitCode: Schema.optional(Schema.Number),
}) {}

export class SpaceRunner extends Context.Service<
  SpaceRunner,
  {
    readonly replay: (request: SpaceRunnerRequest) => Effect.Effect<unknown, SpaceRunnerError>;
  }
>()("pe/SpaceRunner") {
  static readonly unavailable = Layer.succeed(SpaceRunner, {
    replay: () =>
      Effect.fail(
        new SpaceRunnerError({
          code: "unavailable",
          message: "Offline Space replay runs only on the desktop host with Pe.Space.Runner.",
        }),
      ),
  });
}

export interface SpaceStagedFile {
  readonly sha256: string;
  readonly byteLength: number;
}
export interface SpaceStagingReceipt {
  readonly token: string;
  readonly snapshot: SpaceStagedFile | null;
  readonly chunks: ReadonlyArray<SpaceStagedFile>;
  readonly scene: SpaceStagedFile | null;
}
export interface StagedSpaceCapture {
  readonly snapshot: Uint8Array | null;
  readonly chunks: ReadonlyMap<Sha256, Uint8Array>;
  readonly scene: Uint8Array | null;
}
export class SpaceStagingError extends Schema.TaggedError<SpaceStagingError>()(
  "SpaceStagingError",
  {
    code: Schema.Literals(["unavailable", "invalid"]),
    message: Schema.String,
  },
) {}
export class SpaceStagingInbox extends Context.Service<
  SpaceStagingInbox,
  {
    readonly take: (
      receipt: SpaceStagingReceipt,
    ) => Effect.Effect<StagedSpaceCapture, SpaceStagingError>;
  }
>()("pe/SpaceStagingInbox") {
  static readonly unavailable = Layer.succeed(SpaceStagingInbox, {
    take: () =>
      Effect.fail(
        new SpaceStagingError({
          code: "unavailable",
          message: "Space staging is shared only between Revit and the desktop host.",
        }),
      ),
  });
}
