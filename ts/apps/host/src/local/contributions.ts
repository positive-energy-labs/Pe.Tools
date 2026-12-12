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
import { withInvocationContext } from "@pe/runtime/context";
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
  const message = error instanceof Error ? error.message : String(error);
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
  /** Bound host base URL forwarded into `withInvocationContext` for `contextFetch`. */
  readonly hostBaseUrl?: string;
  /** Additional transport headers forwarded into `withInvocationContext`. */
  readonly headers?: Readonly<Record<string, string>>;
}

/** Build desktop-only MCP `ToolContribution`s wrapped in `withInvocationContext` so `contextFetch` preserves caller/signal. */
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
          const { requestId, caller } = yield* RequestIdentity;
          const parsed = yield* Effect.try({
            try: () => tool.inputSchema.parse(input),
            catch: (error) => ({
              message: error instanceof Error ? error.message : String(error),
            }),
          });
          return yield* Effect.tryPromise({
            try: (signal) =>
              withInvocationContext(
                {
                  caller,
                  signal,
                  ...(options.hostBaseUrl ? { hostBaseUrl: options.hostBaseUrl } : {}),
                  ...(options.headers ? { headers: options.headers } : {}),
                },
                () =>
                  tool.execute(parsed as never, {
                    agent: { toolCallId: requestId },
                    mcp: { extra: { requestId } },
                  }),
              ),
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

/** Explicit pre-dispatch refusal codes matching production `sdk-dispatch.ts`. */
const NOT_DISPATCHED = new Set([
  "op.stale-expectation",
  "op.intent-conflict",
  "op.admission-unavailable",
  "op.request-id-unusable",
  "session.dialog-identity-required",
  "session.dialog-identity-stale",
  "session.dialog-receiver-unavailable",
  "session.bad-invocation",
  "session.year-mismatch",
  "session.no-sessions-for-year",
]);

export interface RevitCliDiagnostic {
  readonly code: string;
  readonly detail: string;
}

export interface RevitCliEnvelope<T = unknown> {
  readonly exitCode: number;
  readonly diagnostics: ReadonlyArray<RevitCliDiagnostic>;
  readonly result: T;
}

type OpRead = OpReceiptResponseResult | OpReceiptResult | OpStateResult;

interface SupervisorResponse {
  readonly verdict?: string;
  readonly code?: string | null;
  readonly result?: {
    readonly state?: string;
    readonly legs?: readonly unknown[];
  } | null;
}

/**
 * Pure classifier for `pe-revit` CLI dispatch envelopes, enforcing 100% of `sdk-dispatch.ts`
 * requestId identity and pre-dispatch refusal invariants.
 */
export function classifyRevitCliReply(
  rawArgv: readonly string[],
  args: readonly string[],
  requestId: string,
  envelope: RevitCliEnvelope,
): AttemptOutcome {
  const result = (
    envelope.result && typeof envelope.result === "object" ? envelope.result : null
  ) as {
    readonly state?: string;
    readonly requestId?: string | null;
    readonly legs?: readonly unknown[];
    readonly ok?: boolean;
    readonly verb?: string;
  } | null;
  const state = result?.state;
  const expectsRequestId = rawArgv.includes(SDK_REQUEST_ID);
  const reportedId =
    typeof result?.requestId === "string" && result.requestId.length > 0 ? result.requestId : null;
  const isBootstrap = args[0] === "bootstrap";
  const isSessionList = args[0] === "session" && args[1] === "list";

  const identityMatches = expectsRequestId
    ? reportedId === requestId
    : (isBootstrap || isSessionList) &&
      (reportedId === null || reportedId === requestId) &&
      (!isBootstrap || !result?.verb || result.verb === args[1]);

  const detail =
    envelope.diagnostics.map((d) => `${d.code}: ${d.detail}`).join("; ") ||
    `pe-revit ${state ?? "answered no state"}`;

  if (isBootstrap) {
    if (!identityMatches) {
      return {
        kind: "unknown",
        dispatched: true,
        message: "Bootstrap SDK reply did not match the invoked verb.",
      };
    }
    if (envelope.exitCode !== 0 || !result?.ok || envelope.diagnostics.length) {
      return {
        kind: "failed",
        status: 502,
        message: "Bootstrap operation failed; inspect the SDK envelope.",
        payload: envelope,
      };
    }
    return { kind: "succeeded", result: envelope };
  }

  if (envelope.diagnostics.some((d) => d.code === "doc.missing-links")) {
    if (!identityMatches) {
      return { kind: "unknown", dispatched: true, message: detail };
    }
    return { kind: "failed", status: 409, message: detail, payload: envelope };
  }

  if (!state && (envelope.exitCode === 2 || envelope.exitCode === 3)) {
    if (expectsRequestId && reportedId !== null && reportedId !== requestId) {
      return { kind: "unknown", dispatched: false, message: detail };
    }
    return { kind: "refused", message: detail };
  }

  const hasLegs = Boolean(result?.legs?.length);
  const preDispatchRefusal =
    (state === "refused" || state === "bad-invocation") &&
    !hasLegs &&
    (args[0] === "doc" || envelope.diagnostics.some((d) => NOT_DISPATCHED.has(d.code)));

  if (preDispatchRefusal) {
    // A mismatched non-null requestId belongs to another command, never a refusal of this one.
    if (expectsRequestId && reportedId !== null && reportedId !== requestId) {
      return { kind: "unknown", dispatched: false, message: detail };
    }
    return { kind: "refused", message: detail };
  }

  const isTerminalState =
    state === "ok" ||
    state === "failed" ||
    state === "cancelled" ||
    (state === "refused" && hasLegs);

  if (!identityMatches) {
    return {
      kind: "unknown",
      dispatched: isTerminalState || hasLegs,
      message: detail,
    };
  }

  if (state === "ok") return { kind: "succeeded", result: envelope.result };
  if (state === "failed") {
    return { kind: "failed", status: 502, message: detail, payload: result };
  }
  if (state === "cancelled") return { kind: "cancelled" };
  if (state === "refused" && hasLegs) {
    return { kind: "failed", status: 409, message: detail, payload: result };
  }
  return { kind: "unknown", dispatched: hasLegs, message: detail };
}

/**
 * Pure classifier for `pe-revit op result` recovery envelopes, enforcing `sdk-dispatch.ts`
 * `recoverSdkStep` invariants: terminal `failed`/`refused` require `response != null` (or
 * `op.unknown-request` for pre-dispatch refusal, or `abandoned` + `op.process-dead`).
 */
export function classifyRevitCliOpState(
  requestId: string,
  envelope: RevitCliEnvelope<OpRead>,
): AttemptOutcome {
  const result = envelope.result;
  if (!result || result.requestId !== requestId) {
    return {
      kind: "unknown",
      dispatched: true,
      message: "SDK opState reply did not match the requested id.",
    };
  }
  const unknownRequest = envelope.diagnostics.some((d) => d.code === "op.unknown-request");
  const processDead = envelope.diagnostics.some((d) => d.code === "op.process-dead");
  const answered = "response" in result && result.response != null;
  const receipt =
    "receipt" in result && result.receipt && typeof result.receipt === "object"
      ? (result.receipt as {
          readonly requestId?: string;
          readonly key?: string;
          readonly verdict?: string;
        })
      : null;
  const isSupervisor = typeof receipt?.key === "string" && receipt.key.startsWith("session.");

  if (result.state === "abandoned" && processDead) {
    if (isSupervisor) {
      return {
        kind: "unknown",
        dispatched: true,
        message:
          "The pe-revit supervisor exited; session liveness must be checked before settling.",
      };
    }
    return {
      kind: "failed",
      status: 410,
      message: "The Revit running it is gone; what it did in that Revit ended with it.",
    };
  }

  if (isSupervisor && !unknownRequest) {
    if (!answered || receipt?.requestId !== requestId || receipt.verdict !== result.state) {
      return {
        kind: "unknown",
        dispatched: true,
        message: "SDK supervisor receipt did not attest a matching settled outcome.",
      };
    }
    const answer = result.response as SupervisorResponse;
    if (
      answer.verdict !== result.state ||
      (answer.result && answer.result.state !== result.state)
    ) {
      return {
        kind: "unknown",
        dispatched: true,
        message: "SDK supervisor response disagreed with receipt state.",
      };
    }
  }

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
  if (result.state === "refused" && answered) {
    if (isSupervisor) {
      const answer = result.response as SupervisorResponse;
      if (!answer.result?.legs?.length && NOT_DISPATCHED.has(answer.code ?? "")) {
        return {
          kind: "refused",
          message: "The SDK refused this supervisor action before dispatch.",
        };
      }
    }
    return {
      kind: "failed",
      status: 409,
      message: "The SDK refused this admitted action.",
      payload: result.response,
    };
  }
  if (result.state === "failed" && answered) {
    return {
      kind: "failed",
      status: 502,
      message: "The SDK recorded this action failed.",
      payload: result.response,
    };
  }
  return {
    kind: "unknown",
    dispatched: true,
    message: `The SDK reports state '${result.state}'.`,
  };
}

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
    const rawArgv = parsed.data.argv;
    const args = rawArgv.map((arg) => (arg === SDK_REQUEST_ID ? step.requestId : arg));
    const spawned = yield* Effect.tryPromise({
      try: () => sdkEnvelope<unknown>(args, parsed.data.limit ?? "15 minutes"),
      catch: (error) => (error instanceof Error ? error.message : String(error)),
    }).pipe(Effect.result);

    if (spawned._tag === "Failure") {
      return { kind: "unknown", dispatched: true, message: spawned.failure };
    }
    return classifyRevitCliReply(rawArgv, args, step.requestId, spawned.success);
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
    return classifyRevitCliOpState(requestId, spawned.success);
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
