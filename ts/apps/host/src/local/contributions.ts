import { NodeServices } from "@effect/platform-node";
import { pageKeyOf, pageSlugOf } from "@pe/host-contracts/agent";
import { opResultArgv } from "@pe/host-contracts/pe-revit-contract";
import {
  HostContributions,
  PagePreviewCapturer,
  PagePreviewError,
  RequestIdentity,
  RhvacError,
  RhvacRunner,
  type AttemptOutcome,
  type PagePreview,
  type PagePreviewRequest,
  type RhvacOp,
  type RhvacRequest,
  type RouteContribution,
  type StepContribution,
  type ToolContribution,
} from "@pe/host-core";
import { LocalOpError } from "@pe/host-internal/local-error";
import { inProcessToolHost, peaProductTools, processToolHost } from "@pe/mcps";
import type {
  RhvacListRequest,
  RhvacPathRequest,
  RhvacSyncRequest,
} from "@pe/rooms-contract/local-operations";
import {
  rhvacAssembliesDesktop,
  rhvacLaunchDesktop,
  rhvacListDesktop,
  rhvacOpenDesktop,
  rhvacSyncDesktop,
  rhvacTakeoffDesktop,
  type RhvacRoots,
} from "./rhvac-runner.ts";
import { Effect, Layer } from "effect";
import { z } from "zod";
import { capturePage } from "../page-publication.ts";
import {
  cancelSdkStep,
  classifySdkEnvelope,
  classifySdkOpState,
  SDK_REQUEST_ID,
  sdkEnvelope,
  type SdkCliLaunchConfig,
  type SdkEnvelopeShape,
  type SdkOpRead,
} from "./sdk-cli-step.ts";

/* ── 1. PagePreviewCapturer (Edge / @pe/browser) ─────────────────────────────────────────── */

function classifyPagePreviewError(error: unknown): PagePreviewError {
  if (error instanceof PagePreviewError) return error;
  const message = error instanceof Error ? error.message : String(error);
  if (/requires an installed Microsoft Edge/i.test(message)) {
    return new PagePreviewError({ code: "unavailable", message });
  }
  if (/blocked/i.test(message)) return new PagePreviewError({ code: "blocked", message });
  if (/exceeds the (?:10000px|10 MiB)/i.test(message)) {
    return new PagePreviewError({ code: "too-large", message });
  }
  if (/exceeded its .* deadline|timed out/i.test(message)) {
    return new PagePreviewError({ code: "timeout", message });
  }
  return new PagePreviewError({ code: "failed", message });
}

/** Desktop `PagePreviewCapturer` Layer wrapping `page-publication.ts` / `@pe/browser`. */
export const desktopPagePreviewCapturerLayer: Layer.Layer<PagePreviewCapturer> = Layer.succeed(
  PagePreviewCapturer,
  PagePreviewCapturer.of({
    capture: Effect.fn("DesktopPagePreviewCapturer.capture")(function* (
      request: PagePreviewRequest,
    ): Effect.fn.Return<PagePreview, PagePreviewError> {
      const slug =
        pageSlugOf(request.pageKey) ?? (pageKeyOf(request.pageKey) ? request.pageKey : null);
      if (!slug) {
        return yield* new PagePreviewError({
          code: "failed",
          message: `Invalid Page key '${request.pageKey}'.`,
        });
      }
      const captured = yield* Effect.tryPromise({
        try: () =>
          capturePage(
            { kind: "page", slug, title: slug, html: request.html, width: request.width },
            request.origin,
            request.library,
          ),
        catch: classifyPagePreviewError,
      });
      const buf = Buffer.from(captured.data, "base64");
      return {
        mimeType: "image/png",
        png: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
        width: captured.width,
        height: captured.height,
      };
    }),
  }),
);

/* ── 2. RhvacRunner (Windows 32-bit Jet / PowerShell lane) ───────────────────────────────── */

function classifyRhvacError(op: RhvacOp, error: unknown): RhvacError {
  if (error instanceof RhvacError) return error;
  const status = error instanceof LocalOpError ? error.statusCode : undefined;
  const message =
    error instanceof LocalOpError
      ? error.note
      : error instanceof Error
        ? error.message
        : String(error);
  if (status === 501 || /unavailable|32-bit PowerShell not found/i.test(message)) {
    return new RhvacError({ op, code: "unavailable", message });
  }
  if (status === 400) return new RhvacError({ op, code: "invalid", message });
  if (status === 404 || /not found/i.test(message)) {
    return new RhvacError({ op, code: "not-found", message });
  }
  if (/timed out/i.test(message)) return new RhvacError({ op, code: "timeout", message });
  return new RhvacError({ op, code: "failed", message });
}

/** Desktop `RhvacRunner` Layer executing the real desktop RHVAC runner (`./rhvac-runner.ts`). */
export function desktopRhvacRunnerLayer(roots: RhvacRoots): Layer.Layer<RhvacRunner> {
  return Layer.succeed(
    RhvacRunner,
    RhvacRunner.of({
      run: Effect.fn("DesktopRhvacRunner.run")(function* (
        request: RhvacRequest,
      ): Effect.fn.Return<unknown, RhvacError> {
        const execute = (): Effect.Effect<unknown, LocalOpError, NodeServices.NodeServices> => {
          switch (request.op) {
            case "open":
              return rhvacOpenDesktop(roots, request.input as RhvacPathRequest);
            case "assemblies":
              return rhvacAssembliesDesktop(roots, request.input as RhvacPathRequest);
            case "sync":
              return rhvacSyncDesktop(
                roots,
                request.input as RhvacSyncRequest,
                request.expectedVersion,
              );
            case "launch":
              return rhvacLaunchDesktop(request.input as RhvacPathRequest);
            case "list":
              return rhvacListDesktop(request.input as RhvacListRequest);
            case "takeoff":
              return rhvacTakeoffDesktop(request.input as RhvacPathRequest);
          }
        };
        return yield* execute().pipe(
          Effect.provide(NodeServices.layer),
          Effect.mapError((error) => classifyRhvacError(request.op, error)),
        );
      }),
    }),
  );
}

/* ── 3. LocalMcpTools (Revit web scrapers, read_document, read_image, browser_*) ─────────── */

const LOCAL_TOOL_KEYS = [
  "revit_docs_search",
  "revit_docs_fetch",
  "read_document",
  "read_image",
  "browser_open",
  "browser_snapshot",
  "browser_act",
  "browser_takeover",
  "browser_resume",
  "browser_close",
] as const satisfies ReadonlyArray<keyof typeof peaProductTools>;

type LocalToolKey = (typeof LOCAL_TOOL_KEYS)[number];

const BROWSER_WRITE_TOOLS = new Set<LocalToolKey>([
  "browser_open",
  "browser_act",
  "browser_takeover",
  "browser_resume",
  "browser_close",
]);

function toolWrites(key: LocalToolKey, tool: unknown): boolean {
  if (
    typeof tool === "object" &&
    tool !== null &&
    "writes" in tool &&
    typeof (tool as { readonly writes?: unknown }).writes === "boolean"
  ) {
    return (tool as { readonly writes: boolean }).writes;
  }
  return BROWSER_WRITE_TOOLS.has(key);
}

export interface LocalMcpToolsOptions {
  /** Bound host base URL for out-of-process fallback (`processToolHost`). */
  readonly hostBaseUrl?: string;
  /** Optional in-process HTTP handler (`InProcDoor`) for zero-loopback MCP tool calls (P-009). */
  readonly handle?: (
    identity: import("@pe/host-core").RequestIdentityValue,
  ) => (request: Request) => Promise<Response>;
}

/** Build desktop-only MCP `ToolContribution`s over explicit `PeaToolHost` (zero ALS, P-009). */
export function makeLocalMcpTools(
  options: LocalMcpToolsOptions = {},
): ReadonlyArray<ToolContribution> {
  return LOCAL_TOOL_KEYS.map((key) => {
    const tool = peaProductTools[key];
    return {
      name: tool.id,
      description: tool.description,
      input: tool.inputSchema,
      writes: toolWrites(key, tool),
      run: (input: unknown) =>
        Effect.gen(function* () {
          const identity = yield* RequestIdentity;
          const { requestId, caller } = identity;
          const parsed = yield* Effect.try({
            try: () => tool.inputSchema.parse(input),
            catch: (error) => ({
              message: error instanceof Error ? error.message : String(error),
            }),
          });
          return yield* Effect.tryPromise({
            try: async (signal) => {
              const bound = options.handle
                ? inProcessToolHost({
                    handle: options.handle(identity),
                    caller,
                    publicBaseUrl: options.hostBaseUrl ?? "http://127.0.0.1:0",
                    signal,
                  })
                : { host: processToolHost(options.hostBaseUrl, signal), release: () => {} };
              try {
                return await tool.execute(parsed as never, {
                  agent: { toolCallId: requestId },
                  mcp: { extra: { requestId } },
                  host: bound.host,
                });
              } finally {
                bound.release();
              }
            },
            catch: (error) => ({
              message: error instanceof Error ? error.message : String(error),
            }),
          });
        }),
    } satisfies ToolContribution;
  });
}

/* ── 4. RevitLaunchStep (`pe-revit` CLI StepContribution) ────────────────────────────────── */

const revitCliStepInput = z.object({
  argv: z.array(z.string()).min(1),
  limit: z.enum(["2 minutes", "15 minutes"]).optional(),
});

/** Map the canonical `sdk-dispatch.ts` envelope classification into a portable `AttemptOutcome`. */
export function classifyRevitCliReply(
  rawArgv: readonly string[],
  args: readonly string[],
  requestId: string,
  envelope: SdkEnvelopeShape,
): AttemptOutcome {
  const classified = classifySdkEnvelope({ argv: rawArgv }, args, requestId, envelope);
  switch (classified.kind) {
    case "ok":
      return { kind: "succeeded", result: classified.value };
    case "terminal-error":
      return classified.outcome === "cancelled"
        ? { kind: "cancelled" }
        : {
            kind: "failed",
            status: classified.status,
            message: classified.message,
            payload: classified.payload,
          };
    case "refused":
      return { kind: "refused", message: classified.message };
    case "unknown":
      return {
        kind: "unknown",
        dispatched: classified.dispatched,
        message: classified.message,
      };
  }
}

/** Delegate `pe-revit op result` recovery classification to the canonical `sdk-dispatch.ts` owner. */
export function classifyRevitCliOpState(
  requestId: string,
  envelope: SdkEnvelopeShape<SdkOpRead>,
): AttemptOutcome {
  return classifySdkOpState(requestId, envelope);
}

/** Build the desktop `StepContribution` for `pe-revit` CLI steps (dispatch, opState recovery, cancel). */
export function makeRevitLaunchStep(
  kind = "pe-revit-cli",
  config?: SdkCliLaunchConfig,
): StepContribution {
  const dispatch = Effect.fn("DesktopRevitLaunchStep.dispatch")(function* (step: {
    readonly requestId: string;
    readonly key: string;
    readonly input: unknown;
  }): Effect.fn.Return<AttemptOutcome> {
    const parsed = revitCliStepInput.safeParse(step.input);
    if (!parsed.success) {
      return { kind: "refused", message: "Invalid pe-revit step input." };
    }
    if (!config) {
      return { kind: "refused", message: "Desktop host config is required to launch pe-revit." };
    }
    const rawArgv = parsed.data.argv;
    const args = rawArgv.map((arg) => (arg === SDK_REQUEST_ID ? step.requestId : arg));
    const spawned = yield* sdkEnvelope<unknown>(
      config,
      args,
      parsed.data.limit ?? "15 minutes",
    ).pipe(
      Effect.mapError((error) => error.message),
      Effect.result,
    );

    if (spawned._tag === "Failure") {
      return { kind: "unknown", dispatched: true, message: spawned.failure };
    }
    return classifyRevitCliReply(rawArgv, args, step.requestId, spawned.success);
  });

  const opState = Effect.fn("DesktopRevitLaunchStep.opState")(function* (
    requestId: string,
  ): Effect.fn.Return<AttemptOutcome> {
    if (!config) {
      return {
        kind: "unknown",
        dispatched: true,
        message: "Desktop host config is required to read pe-revit op state.",
      };
    }
    const spawned = yield* sdkEnvelope<SdkOpRead>(config, opResultArgv({ requestId })).pipe(
      Effect.mapError((error) => error.message),
      Effect.result,
    );

    if (spawned._tag === "Failure") {
      return { kind: "unknown", dispatched: true, message: spawned.failure };
    }
    return classifyRevitCliOpState(requestId, spawned.success);
  });

  const cancel = Effect.fn("DesktopRevitLaunchStep.cancel")(function* (requestId: string) {
    if (!config) return;
    yield* cancelSdkStep(config, requestId).pipe(Effect.ignore);
  });

  return { kind, dispatch, opState, cancel };
}

export interface DesktopContributionsOptions {
  readonly routes?: ReadonlyArray<RouteContribution>;
  readonly tools?: ReadonlyArray<ToolContribution>;
  readonly steps?: ReadonlyArray<StepContribution>;
  readonly localMcp?: LocalMcpToolsOptions;
  readonly revitCliConfig?: SdkCliLaunchConfig;
}

/** Convenience `HostContributions` Layer bundling desktop tools, `pe-revit` CLI step, and optional routes. */
export function desktopContributionsLayer(
  options: DesktopContributionsOptions = {},
): Layer.Layer<HostContributions> {
  return Layer.succeed(HostContributions, {
    routes: options.routes ?? [],
    tools: options.tools ?? makeLocalMcpTools(options.localMcp),
    steps: options.steps ?? [makeRevitLaunchStep("pe-revit-cli", options.revitCliConfig)],
  });
}
