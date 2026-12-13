/**
 * What a shell adds to the core (ADR 0072 amendment). Two kinds:
 * - `HostContributions` (routes, tools, steps): plain lists the shell registers at boot.
 * - Optional desktop services: typed tags core code may `yield*`, each with an `unavailable` Layer
 *   for shells that lack the capability (cloud, Gate 3). The desktop shell (`apps/host/src/local/`)
 *   provides the real ones, so PowerShell and RHVAC never enter the core graph.
 */
import { Context, Effect, Layer, Schema } from "effect";

export {
  HostContributions,
  type RouteContribution,
  type StepContribution,
  type ToolContribution,
} from "./ports.ts";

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
