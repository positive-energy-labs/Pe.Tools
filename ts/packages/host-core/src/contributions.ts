/**
 * What a shell adds to the core (ADR 0072 amendment). Two kinds:
 * - `HostContributions` (routes, steps): plain lists the shell registers at boot.
 * - Optional desktop services: typed tags core code may `yield*`, each with an `unavailable` Layer
 *   for shells that lack the capability (cloud, Gate 3). The desktop shell (`apps/host/src/local/`)
 *   provides the real ones, so PowerShell and RHVAC never enter the core graph.
 */
import { Context, Effect, Layer, Schema } from "effect";

export { HostContributions, type RouteContribution, type StepContribution } from "./ports.ts";

/* ── RhvacRunner: the Windows-only Elite RHVAC lane ───────────────────────────────────────── */
/** One per `rhvac.*` local operation. */
export type RhvacOp = "open" | "assemblies" | "sync" | "launch" | "list" | "takeoff";
export interface RhvacRequest {
  readonly op: RhvacOp;
  /** The op's `@pe/rooms-contract/local-operations` request; for `sync`, with its rows already
   *  assembled by the rooms host. `.r10` paths are the person's own files: never persisted by core. */
  readonly input: unknown;
  /** `sync` only: the file version the person last read; a mismatch refuses before any write. */
  readonly expectedVersion?: string;
}
export class RhvacError extends Schema.TaggedError<RhvacError>()("RhvacError", {
  op: Schema.Literals(["open", "assemblies", "sync", "launch", "list", "takeoff"]),
  /** `unavailable`: no 32-bit Jet lane here (cloud, installed lane, non-Windows). */
  code: Schema.Literals(["unavailable", "invalid", "not-found", "timeout", "failed"]),
  message: Schema.String,
}) {}
export class RhvacRunner extends Context.Service<
  RhvacRunner,
  {
    /** Runs the op to completion and returns its contract data, which the caller decodes. */
    readonly run: (request: RhvacRequest) => Effect.Effect<unknown, RhvacError>;
  }
>()("pe/RhvacRunner") {
  /** Cloud and Gate 3: every op refuses as `unavailable`. */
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

/* ── SpaceRunner: offline portable spatial replay runner ─────────────────────────────────── */
/** One content-addressed binary geometry chunk supplied alongside a replay request. */
export interface SpaceRunnerChunk {
  /** Lowercase 64-char SHA-256 hex digest matching `GeometryChunkRef.sha256`. */
  readonly sha256: string;
  /** Raw `PESG` v1 binary chunk bytes. */
  readonly bytes: Uint8Array;
}

/** One bounded offline replay request executed by `Pe.Space.Runner`. */
export interface SpaceRunnerRequest {
  /** Versioned `SpaceReplayRequest` JSON payload (camelCase C# contract). */
  readonly request: unknown;
  /** Deduplicated binary geometry chunks referenced by `request.snapshot.chunks`. */
  readonly chunks: ReadonlyArray<SpaceRunnerChunk>;
  /** Optional per-request execution timeout in milliseconds. */
  readonly timeoutMs?: number;
  /** Optional caller abort signal that terminates the runner process cleanly. */
  readonly signal?: AbortSignal;
}

export class SpaceRunnerError extends Schema.TaggedError<SpaceRunnerError>()("SpaceRunnerError", {
  /**
   * `unavailable`: no desktop runner binary here (cloud, Gate 3, or missing installed runner).
   * `invalid`: malformed request, protocol/framing error, or undecodable runner stdout.
   * `timeout`: runner exceeded its bounded execution timeout and was terminated.
   * `cancelled`: caller interrupted or aborted execution and runner was terminated.
   * `failed`: runner failed to spawn or exited with a non-zero status.
   */
  code: Schema.Literals(["unavailable", "invalid", "timeout", "cancelled", "failed"]),
  message: Schema.String,
  stderr: Schema.optional(Schema.String),
  exitCode: Schema.optional(Schema.Number),
}) {}

export class SpaceRunner extends Context.Service<
  SpaceRunner,
  {
    /** Executes one bounded offline spatial replay and returns the parsed `SpaceReplayResponse` JSON. */
    readonly replay: (request: SpaceRunnerRequest) => Effect.Effect<unknown, SpaceRunnerError>;
  }
>()("pe/SpaceRunner") {
  /** Cloud and Gate 3: every replay refuses as `unavailable`. */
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

/* ── SpaceStagingInbox: private Revit → host handoff for Space captures ───────────────────── */
/** One staged file as Revit's receipt names it (C# `SpaceStagedFile`). */
export interface SpaceStagedFile {
  readonly sha256: string;
  readonly byteLength: number;
}
/** C# `SpaceStagingReceipt`: an operation-scoped folder token, never a path. */
export interface SpaceStagingReceipt {
  readonly token: string;
  readonly snapshot: SpaceStagedFile | null;
  readonly chunks: ReadonlyArray<SpaceStagedFile>;
  readonly scene: SpaceStagedFile | null;
  readonly ifcDirect?: SpaceStagedFile | null;
}
/** Every receipt file read and verified (length and SHA-256), in receipt order. */
export interface StagedSpaceCapture {
  readonly snapshot: Uint8Array | null;
  readonly chunks: ReadonlyArray<Uint8Array>;
  readonly scene: Uint8Array | null;
  readonly ifcDirect?: Uint8Array | null;
}
export class SpaceStagingError extends Schema.TaggedError<SpaceStagingError>()(
  "SpaceStagingError",
  {
    /** `unavailable`: no shared staging folder here. `invalid`: missing, extra or mismatched bytes. */
    code: Schema.Literals(["unavailable", "invalid"]),
    message: Schema.String,
  },
) {}
export class SpaceStagingInbox extends Context.Service<
  SpaceStagingInbox,
  {
    /** Reads and verifies the token's files, then removes the folder whether or not they verified. */
    readonly take: (
      receipt: SpaceStagingReceipt,
    ) => Effect.Effect<StagedSpaceCapture, SpaceStagingError>;
    /** Removes ONLY the single owned 32-hex token folder (no-op if absent or invalid; zero collateral). */
    readonly discardToken: (token: string) => Effect.Effect<void>;
  }
>()("pe/SpaceStagingInbox") {
  /** Cloud and Gate 3: no Revit on this machine shares a staging folder with the host. */
  static readonly unavailable = Layer.succeed(SpaceStagingInbox, {
    take: () =>
      Effect.fail(
        new SpaceStagingError({
          code: "unavailable",
          message: "Space staging is shared only between Revit and the desktop host.",
        }),
      ),
    discardToken: () => Effect.void,
  });
}
