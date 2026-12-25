import { statusForRhvacError } from "@pe/host-internal/rhvac-file";
import { NodeServices } from "@effect/platform-node";
import { documentActTargetSchema, type DocumentActTarget } from "@pe/host-contracts/agent";
import { opResultArgv } from "@pe/host-contracts/pe-revit-contract";
import {
  HostContributions,
  RhvacError,
  RhvacRunner,
  type AttemptOutcome,
  type RhvacOp,
  type RhvacRequest,
  type RouteContribution,
  type StepContribution,
} from "@pe/host-core";
import { LocalOpError } from "@pe/host-internal/local-error";
import type {
  RhvacListRequest,
  RhvacPathRequest,
  RhvacSyncRequest,
} from "@pe/rooms-contract/local-operations";
import {
  rhvacHashDesktop,
  rhvacInspectDesktop,
  rhvacLaunchDesktop,
  rhvacListDesktop,
  rhvacSyncDesktop,
  rhvacTakeoffDesktop,
  type RhvacRoots,
} from "./rhvac-runner.ts";
import { Effect, Layer } from "effect";
import { z } from "zod";
import {
  cancelSdkStep,
  classifyRevitCliReply,
  classifyRevitCliOpState,
  SDK_REQUEST_ID,
  sdkEnvelope,
  type SdkCliLaunchConfig,
  type SdkOpRead,
} from "./sdk-cli-step.ts";

export function classifyRhvacError(op: RhvacOp, error: unknown): RhvacError {
  if (error instanceof RhvacError) return error;
  const status = error instanceof LocalOpError ? error.statusCode : undefined;
  const message =
    error instanceof LocalOpError
      ? error.note
      : error instanceof Error
        ? error.message
        : String(error);
  const refusal = /^REFUSED: .*\S/m.exec(message)?.[0];
  if (refusal) return new RhvacError({ op, code: "invalid", message: refusal });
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

export function desktopRhvacRunnerLayer(roots: RhvacRoots): Layer.Layer<RhvacRunner> {
  return Layer.succeed(
    RhvacRunner,
    RhvacRunner.of({
      run: Effect.fn("DesktopRhvacRunner.run")(function* (
        request: RhvacRequest,
      ): Effect.fn.Return<unknown, RhvacError> {
        const execute = (): Effect.Effect<unknown, LocalOpError, NodeServices.NodeServices> => {
          switch (request.op) {
            case "hash":
              return rhvacHashDesktop(request.input as RhvacPathRequest);
            case "inspect":
              return rhvacInspectDesktop(roots, request.input as RhvacPathRequest);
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

const revitCliStepInput = z.object({
  argv: z.array(z.string()).min(1),
  limit: z.enum(["2 minutes", "15 minutes"]).optional(),
  expectSession: z.string().optional(),
  keepEnvelope: z.boolean().optional(),
  document: documentActTargetSchema.optional(),
  process: z.object({ pid: z.number().int(), processStartUtc: z.string() }).optional(),
});

export interface RevitCliStepOptions {
  readonly verifyDocumentFence?: (
    process: { readonly pid: number; readonly processStartUtc: string },
    document: DocumentActTarget,
  ) => Effect.Effect<void, { readonly message: string }>;
}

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
  readonly steps?: ReadonlyArray<StepContribution>;
  readonly revitCliConfig?: SdkCliLaunchConfig;
  readonly revitCliStepOptions?: RevitCliStepOptions;
}

export {
  desktopSpaceRunnerLayer,
  encodeSpaceReplayFrame,
  resolveSpaceRunnerExecutable,
  type DesktopSpaceRunnerOptions,
  type SpaceRunnerCommand,
} from "./space-runner.ts";

export function desktopContributionsLayer(
  options: DesktopContributionsOptions,
): Layer.Layer<HostContributions, never, RhvacRunner> {
  return Layer.effect(
    HostContributions,
    RhvacRunner.pipe(
      Effect.map((runner) => ({
        routes: options.routes ?? [],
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
