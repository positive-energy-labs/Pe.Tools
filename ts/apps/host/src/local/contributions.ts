import { statusForRhvacError } from "@pe/rooms-host/rhvac";
import { NodeServices } from "@effect/platform-node";
import { documentActTargetSchema, type DocumentActTarget } from "@pe/host-contracts/agent";
import { opResultArgv } from "@pe/host-contracts/pe-revit-contract";
import {
  HostContributions,
  RequestIdentity,
  RhvacError,
  RhvacRunner,
  type AttemptOutcome,
  type RhvacOp,
  type RhvacRequest,
  type RouteContribution,
  type StepContribution,
  type ToolContribution,
} from "@pe/host-core";
import { LocalOpError } from "@pe/host-internal/local-error";
import { inProcessToolHost, peaProductTools } from "@pe/mcps";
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

/* ── 1. RhvacRunner (Windows 32-bit Jet / PowerShell lane) ───────────────────────────────── */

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
  /** Public address used for links in tool results. */
  readonly publicBaseUrl: () => string;
  readonly handle: (
    identity: import("@pe/host-core").RequestIdentityValue,
  ) => (request: Request) => Promise<Response>;
}

/** Build desktop-only MCP `ToolContribution`s over explicit `PeaToolHost` (zero ALS, P-009). */
export function makeLocalMcpTools(options: LocalMcpToolsOptions): ReadonlyArray<ToolContribution> {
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
              const bound = inProcessToolHost({
                handle: options.handle(identity),
                caller,
                publicBaseUrl: options.publicBaseUrl(),
                signal,
              });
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
  expectSession: z.string().optional(),
  keepEnvelope: z.boolean().optional(),
  document: documentActTargetSchema.optional(),
  process: z.object({ pid: z.number().int(), processStartUtc: z.string() }).optional(),
});

export interface RevitCliStepOptions {
  /** Pre-send exact-process/document fence checked immediately before spawning `pe-revit`. */
  readonly verifyDocumentFence?: (
    process: { readonly pid: number; readonly processStartUtc: string },
    document: DocumentActTarget,
  ) => Effect.Effect<void, { readonly message: string }>;
}

/** Map the canonical `sdk-dispatch.ts` envelope classification into a portable `AttemptOutcome`. */
export function classifyRevitCliReply(
  rawArgv: readonly string[],
  args: readonly string[],
  requestId: string,
  envelope: SdkEnvelopeShape,
  options?: { readonly expectSession?: string; readonly keepEnvelope?: boolean },
): AttemptOutcome {
  const c = classifySdkEnvelope(
    { argv: rawArgv, expectSession: options?.expectSession },
    args,
    requestId,
    envelope,
    options?.keepEnvelope ?? false,
  );
  if (c.kind === "ok") return { kind: "succeeded", result: c.value };
  if (c.kind === "refused") return { kind: "refused", message: c.message };
  if (c.kind === "unknown")
    return { kind: "unknown", dispatched: c.dispatched, message: c.message };
  return c.outcome === "cancelled"
    ? { kind: "cancelled" }
    : { kind: "failed", status: c.status, message: c.message, payload: c.payload };
}

/** Delegate `pe-revit op result` recovery classification to the canonical `sdk-dispatch.ts` owner. */
export const classifyRevitCliOpState = classifySdkOpState;

/** Build the desktop `StepContribution` for `pe-revit` CLI steps (dispatch, opState recovery, cancel). */
export function makeRevitLaunchStep(
  kind = "pe-revit-cli",
  config?: SdkCliLaunchConfig,
  options?: RevitCliStepOptions,
): StepContribution {
  const dispatch = Effect.fn("DesktopRevitLaunchStep.dispatch")(function* (step: {
    readonly requestId: string;
    readonly key: string;
    readonly input: unknown;
  }): Effect.fn.Return<AttemptOutcome> {
    const parsed = revitCliStepInput.safeParse(step.input);
    if (!parsed.success) return { kind: "refused", message: "Invalid pe-revit step input." };
    if (!config)
      return { kind: "refused", message: "Desktop host config is required to launch pe-revit." };
    const {
      argv: rawArgv,
      limit,
      expectSession,
      keepEnvelope,
      document,
      process: proc,
    } = parsed.data;
    if (document || proc) {
      if (!document || !proc || !options?.verifyDocumentFence)
        return {
          kind: "refused",
          message: "Document and process fence verification is required before running pe-revit.",
        };
      const fenced = yield* options.verifyDocumentFence(proc, document).pipe(Effect.result);
      if (fenced._tag === "Failure") return { kind: "refused", message: fenced.failure.message };
    }
    const args = rawArgv.map((arg) => (arg === SDK_REQUEST_ID ? step.requestId : arg));
    const spawned = yield* sdkEnvelope<unknown>(config, args, limit ?? "15 minutes").pipe(
      Effect.mapError((error) => error.message),
      Effect.result,
    );
    if (spawned._tag === "Failure")
      return { kind: "unknown", dispatched: true, message: spawned.failure };
    return classifyRevitCliReply(rawArgv, args, step.requestId, spawned.success, {
      expectSession,
      keepEnvelope,
    });
  });

  const opState = Effect.fn("DesktopRevitLaunchStep.opState")(function* (
    requestId: string,
  ): Effect.fn.Return<AttemptOutcome> {
    if (!config)
      return {
        kind: "unknown",
        dispatched: true,
        message: "Desktop host config is required to read pe-revit op state.",
      };
    const spawned = yield* sdkEnvelope<SdkOpRead>(config, opResultArgv({ requestId })).pipe(
      Effect.mapError((error) => error.message),
      Effect.result,
    );
    if (spawned._tag === "Failure")
      return { kind: "unknown", dispatched: true, message: spawned.failure };
    return classifyRevitCliOpState(requestId, spawned.success);
  });

  const cancel = Effect.fn("DesktopRevitLaunchStep.cancel")(function* (requestId: string) {
    if (!config) return;
    yield* cancelSdkStep(config, requestId).pipe(Effect.ignore);
  });

  return { kind, dispatch, opState, cancel };
}

/** Local RHVAC calls have no external request-id lookup. An interrupted send remains uncertain. */
const rhvacStep = (runner: RhvacRunner["Service"]): StepContribution => ({
  kind: "rhvac",
  dispatch: ({ key, input }) => {
    const op = key === "rhvac.sync" ? "sync" : key === "rhvac.launch" ? "launch" : undefined;
    const parsed = z
      .strictObject({ input: z.unknown(), expectedVersion: z.string().optional() })
      .safeParse(input);
    if (!op || !parsed.success)
      return Effect.succeed({ kind: "refused", message: "Invalid RHVAC step" });
    return runner.run({ op, ...parsed.data }).pipe(
      Effect.match({
        onSuccess: (result): AttemptOutcome => ({ kind: "succeeded", result }),
        onFailure: (error): AttemptOutcome => {
          if (error.code === "timeout")
            return { kind: "unknown", dispatched: true, message: error.message };
          return {
            kind: "failed",
            status: statusForRhvacError(error.code),
            message: error.message,
          };
        },
      }),
    );
  },
  opState: () =>
    Effect.succeed({
      kind: "unknown",
      dispatched: true,
      message: "RHVAC cannot recover an interrupted local operation.",
    }),
  cancel: () => Effect.void,
});

export interface DesktopContributionsOptions {
  readonly routes?: ReadonlyArray<RouteContribution>;
  readonly tools?: ReadonlyArray<ToolContribution>;
  readonly steps?: ReadonlyArray<StepContribution>;
  readonly localMcp: LocalMcpToolsOptions;
  readonly revitCliConfig?: SdkCliLaunchConfig;
  readonly revitCliStepOptions?: RevitCliStepOptions;
}

/** Convenience `HostContributions` Layer bundling desktop tools, `pe-revit` CLI step, and optional routes. */
export function desktopContributionsLayer(
  options: DesktopContributionsOptions,
): Layer.Layer<HostContributions, never, RhvacRunner> {
  return Layer.effect(
    HostContributions,
    RhvacRunner.pipe(
      Effect.map((runner) => ({
        routes: options.routes ?? [],
        tools: options.tools ?? makeLocalMcpTools(options.localMcp),
        steps: [
          ...(options.steps ?? [
            makeRevitLaunchStep(
              "pe-revit-cli",
              options.revitCliConfig,
              options.revitCliStepOptions,
            ),
          ]),
          rhvacStep(runner),
        ],
      })),
    ),
  );
}
