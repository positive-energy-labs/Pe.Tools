import { NodeServices } from "@effect/platform-node";
import { pageKeyOf, pageSlugOf } from "@pe/host-contracts/agent";
import {
  opResultArgv,
  type OpReceiptResponseResult,
  type OpReceiptResult,
  type OpStateResult,
} from "@pe/host-contracts/pe-revit-contract";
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
import { peaProductTools } from "@pe/mcps";
import type {
  RhvacListRequest,
  RhvacPathRequest,
  RhvacSyncRequest,
} from "@pe/rooms-contract/local-operations";
import {
  rhvacAssemblies,
  rhvacLaunch,
  rhvacList,
  rhvacOpen,
  rhvacSync,
  rhvacTakeoff,
  type RhvacRoots,
} from "@pe/rooms-host/rhvac";
import { Effect, Layer } from "effect";
import { z } from "zod";
import { hostOwnership } from "../host-ownership.ts";
import { capturePage } from "../page-publication.ts";
import { cancelSdkStep, SDK_REQUEST_ID, sdkEnvelope } from "../sdk-dispatch.ts";

/* ── 1. PagePreviewCapturer (Edge / @pe/browser) ─────────────────────────────────────────── */

function classifyPagePreviewError(error: unknown): PagePreviewError {
  if (error instanceof PagePreviewError) return error;
  const message = error instanceof Error ? error.message : String(error);
  if (/requires an installed Microsoft Edge/i.test(message)) {
    return new PagePreviewError({ code: "unavailable", message });
  }
  if (/blocked/i.test(message)) {
    return new PagePreviewError({ code: "blocked", message });
  }
  if (/exceeds the (?:10000px|10 MiB)/i.test(message)) {
    return new PagePreviewError({ code: "too-large", message });
  }
  if (/exceeded its .* deadline|timed out/i.test(message)) {
    return new PagePreviewError({ code: "timeout", message });
  }
  return new PagePreviewError({ code: "failed", message });
}

function resolvePageSlug(pageKey: string): string | null {
  const fromCanonical = pageSlugOf(pageKey);
  if (fromCanonical) return fromCanonical;
  return pageKeyOf(pageKey) ? pageKey : null;
}

/** Desktop `PagePreviewCapturer` Layer wrapping `page-publication.ts` / `@pe/browser`. */
export const desktopPagePreviewCapturerLayer: Layer.Layer<PagePreviewCapturer> = Layer.succeed(
  PagePreviewCapturer,
  PagePreviewCapturer.of({
    capture: Effect.fn("DesktopPagePreviewCapturer.capture")(function* (
      request: PagePreviewRequest,
    ): Effect.fn.Return<PagePreview, PagePreviewError> {
      const slug = resolvePageSlug(request.pageKey);
      if (!slug) {
        return yield* new PagePreviewError({
          code: "failed",
          message: `Invalid Page key '${request.pageKey}'.`,
        });
      }
      const captured = yield* Effect.tryPromise({
        try: () =>
          capturePage(
            {
              kind: "page",
              slug,
              title: slug,
              html: request.html,
              width: request.width,
            },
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
  const message = error instanceof Error ? error.message : String(error);
  if (status === 501 || /unavailable|32-bit PowerShell not found/i.test(message)) {
    return new RhvacError({ op, code: "unavailable", message });
  }
  if (status === 400) {
    return new RhvacError({ op, code: "invalid", message });
  }
  if (status === 404 || /not found/i.test(message)) {
    return new RhvacError({ op, code: "not-found", message });
  }
  if (/timed out/i.test(message)) {
    return new RhvacError({ op, code: "timeout", message });
  }
  return new RhvacError({ op, code: "failed", message });
}

/** Desktop `RhvacRunner` Layer wrapping `@pe/rooms-host/rhvac`. */
export function desktopRhvacRunnerLayer(
  roots: RhvacRoots = { sourceRoot: hostOwnership.sourceRoot, rootPath: hostOwnership.rootPath },
): Layer.Layer<RhvacRunner> {
  return Layer.succeed(
    RhvacRunner,
    RhvacRunner.of({
      run: Effect.fn("DesktopRhvacRunner.run")(function* (
        request: RhvacRequest,
      ): Effect.fn.Return<unknown, RhvacError> {
        const execute = (): Effect.Effect<unknown, LocalOpError, NodeServices.NodeServices> => {
          switch (request.op) {
            case "open":
              return rhvacOpen(roots, request.input as RhvacPathRequest);
            case "assemblies":
              return rhvacAssemblies(roots, request.input as RhvacPathRequest);
            case "sync":
              return rhvacSync(roots, request.input as RhvacSyncRequest, request.expectedVersion);
            case "launch":
              return rhvacLaunch(request.input as RhvacPathRequest);
            case "list":
              return rhvacList(request.input as RhvacListRequest);
            case "takeoff":
              return rhvacTakeoff(request.input as RhvacPathRequest);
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

const LOCAL_TOOL_SPECS = [
  { key: "revit_docs_search", writes: false },
  { key: "revit_docs_fetch", writes: false },
  { key: "read_document", writes: false },
  { key: "read_image", writes: false },
  { key: "browser_open", writes: true },
  { key: "browser_snapshot", writes: false },
  { key: "browser_act", writes: true },
  { key: "browser_takeover", writes: true },
  { key: "browser_resume", writes: true },
  { key: "browser_close", writes: true },
] as const satisfies ReadonlyArray<{
  readonly key: keyof typeof peaProductTools;
  readonly writes: boolean;
}>;

/** Build desktop-only MCP `ToolContribution`s (Revit docs scrapers, document/image readers, browser tools). */
export function makeLocalMcpTools(): ReadonlyArray<ToolContribution> {
  return LOCAL_TOOL_SPECS.map(({ key, writes }) => {
    const tool = peaProductTools[key];
    return {
      name: tool.id,
      description: tool.description,
      input: tool.inputSchema,
      writes,
      run: (input: unknown) =>
        Effect.gen(function* () {
          const { requestId } = yield* RequestIdentity;
          const parsed = yield* Effect.try({
            try: () => tool.inputSchema.parse(input),
            catch: (error) => ({
              message: error instanceof Error ? error.message : String(error),
            }),
          });
          return yield* Effect.tryPromise({
            try: () =>
              tool.execute(parsed as never, {
                agent: { toolCallId: requestId },
                mcp: { extra: { requestId } },
              }),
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

type OpRead = OpReceiptResponseResult | OpReceiptResult | OpStateResult;

/** Build the desktop `StepContribution` for `pe-revit` CLI steps (dispatch, opState recovery, cancel). */
export function makeRevitLaunchStep(kind = "pe-revit-cli"): StepContribution {
  const dispatch = Effect.fn("DesktopRevitLaunchStep.dispatch")(function* (step: {
    readonly requestId: string;
    readonly key: string;
    readonly input: unknown;
  }): Effect.fn.Return<AttemptOutcome> {
    const parsed = revitCliStepInput.safeParse(step.input);
    if (!parsed.success) {
      return { kind: "refused", message: "Invalid pe-revit step input." };
    }
    const args = parsed.data.argv.map((arg) => (arg === SDK_REQUEST_ID ? step.requestId : arg));
    const spawned = yield* Effect.tryPromise({
      try: () => sdkEnvelope<unknown>(args, parsed.data.limit ?? "15 minutes"),
      catch: (error) => (error instanceof Error ? error.message : String(error)),
    }).pipe(Effect.result);

    if (spawned._tag === "Failure") {
      return { kind: "unknown", dispatched: true, message: spawned.failure };
    }
    const envelope = spawned.success;
    const result = envelope.result as {
      readonly state?: string;
      readonly requestId?: string | null;
      readonly legs?: readonly unknown[];
    } | null;
    const state = result?.state;
    const detail =
      envelope.diagnostics.map((d) => `${d.code}: ${d.detail}`).join("; ") ||
      `pe-revit ${state ?? "answered no state"}`;

    if (!state && (envelope.exitCode === 2 || envelope.exitCode === 3)) {
      return { kind: "refused", message: detail };
    }
    if ((state === "refused" || state === "bad-invocation") && !result?.legs?.length) {
      return { kind: "refused", message: detail };
    }
    if (state === "ok") {
      return { kind: "succeeded", result: envelope.result };
    }
    if (state === "cancelled") {
      return { kind: "cancelled" };
    }
    if (state === "failed" || state === "refused") {
      return {
        kind: "failed",
        status: state === "refused" ? 409 : 502,
        message: detail,
        payload: envelope.result,
      };
    }
    return {
      kind: "unknown",
      dispatched: Boolean(result?.legs?.length),
      message: detail,
    };
  });

  const opState = Effect.fn("DesktopRevitLaunchStep.opState")(function* (
    requestId: string,
  ): Effect.fn.Return<AttemptOutcome> {
    const spawned = yield* Effect.tryPromise({
      try: () => sdkEnvelope<OpRead>(opResultArgv({ requestId })),
      catch: (error) => (error instanceof Error ? error.message : String(error)),
    }).pipe(Effect.result);

    if (spawned._tag === "Failure") {
      return { kind: "unknown", dispatched: true, message: spawned.failure };
    }
    const envelope = spawned.success;
    const result = envelope.result;
    if (result.requestId !== requestId) {
      return {
        kind: "unknown",
        dispatched: true,
        message: "SDK opState reply did not match the requested id.",
      };
    }
    const unknownRequest = envelope.diagnostics.some((d) => d.code === "op.unknown-request");
    const answered = "response" in result && result.response != null;
    if (result.state === "ok" && answered) {
      return { kind: "succeeded", result: result.response };
    }
    if (result.state === "cancelled" && answered) {
      return { kind: "cancelled" };
    }
    if (result.state === "refused" && unknownRequest) {
      return {
        kind: "refused",
        message: "The SDK never admitted this action; nothing was dispatched.",
      };
    }
    if (result.state === "failed" || result.state === "refused") {
      return {
        kind: "failed",
        status: result.state === "refused" ? 409 : 502,
        message: `The SDK recorded state '${result.state}'.`,
        payload: answered ? result.response : undefined,
      };
    }
    return {
      kind: "unknown",
      dispatched: true,
      message: `The SDK reports state '${result.state}'.`,
    };
  });

  const cancel = Effect.fn("DesktopRevitLaunchStep.cancel")(function* (requestId: string) {
    yield* Effect.tryPromise({
      try: () => cancelSdkStep(requestId),
      catch: () => undefined,
    }).pipe(Effect.ignore);
  });

  return { kind, dispatch, opState, cancel };
}

/** Convenience `HostContributions` Layer bundling desktop tools, `pe-revit` CLI step, and optional routes. */
export function desktopContributionsLayer(
  routes: ReadonlyArray<RouteContribution> = [],
): Layer.Layer<HostContributions> {
  return Layer.succeed(HostContributions, {
    routes,
    tools: makeLocalMcpTools(),
    steps: [makeRevitLaunchStep()],
  });
}
