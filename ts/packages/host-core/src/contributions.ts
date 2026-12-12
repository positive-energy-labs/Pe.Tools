/**
 * What a shell adds to the core (ADR 0072 amendment). Two kinds:
 * - `HostContributions` (routes, tools, steps): plain lists the shell registers at boot.
 * - Optional desktop services: typed tags core code may `yield*`, each with an `unavailable` Layer
 *   for shells that lack the capability (cloud, Gate 3). The desktop shell (`apps/host/src/local/`)
 *   provides the real ones, so `@pe/browser`, Edge, PowerShell and RHVAC never enter the core graph.
 */
import { Context, Effect, Layer, Schema } from "effect";

export {
  HostContributions,
  type RouteContribution,
  type StepContribution,
  type ToolContribution,
} from "./ports.ts";

/* ── PagePreviewCapturer: render one authored Page to a PNG ───────────────────────────────── */
export interface PagePreviewRequest {
  /** The Page's validated key (its slug), which names the capture origin's page path. */
  readonly pageKey: string;
  /** The exact authored HTML. The capturer serves it to a fresh context with no caller auth. */
  readonly html: string;
  /** CSS pixels; the height follows the content up to the capturer's limit. */
  readonly width: number;
  /** The host origin the page loads from, so relative public libraries resolve. */
  readonly origin: string;
  /** Public Page libraries the capture may load (`/pages/pe.js`, ...); `null` blocks the path. */
  readonly library: (path: string) => string | null;
}
export interface PagePreview {
  readonly mimeType: "image/png";
  readonly png: Uint8Array;
  readonly width: number;
  readonly height: number;
}
export class PagePreviewError extends Schema.TaggedError<PagePreviewError>()("PagePreviewError", {
  /** `unavailable`: this shell cannot capture. `blocked`: the page reached outside its sandbox. */
  code: Schema.Literals(["unavailable", "blocked", "too-large", "timeout", "failed"]),
  message: Schema.String,
}) {}
export class PagePreviewCapturer extends Context.Service<
  PagePreviewCapturer,
  {
    readonly capture: (request: PagePreviewRequest) => Effect.Effect<PagePreview, PagePreviewError>;
  }
>()("pe/PagePreviewCapturer") {
  /** Cloud and Gate 3: every capture refuses as `unavailable`. */
  static readonly unavailable = Layer.succeed(PagePreviewCapturer, {
    capture: () =>
      Effect.fail(
        new PagePreviewError({
          code: "unavailable",
          message: "Page capture needs the desktop host's local browser.",
        }),
      ),
  });
}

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
