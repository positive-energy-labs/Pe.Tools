import { statusForRhvacError } from "@pe/host-internal/rhvac-file";
import { NodeServices } from "@effect/platform-node";
import { documentActTargetSchema, type DocumentActTarget } from "@pe/host-contracts/agent";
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
import { classifyOpEnvelope } from "@pe/host-core/fleet";
import { LocalOpError } from "@pe/host-internal/local-error";
import { RevitAgentRpcError, RevitRequestNotSentError } from "@positive-energy/revit-client/client";
import {
  HotReloadOutcomeSchema,
  SeatActionResultSchema,
  SeatDialogDismissRequestSchema,
  SeatDialogPressRequestSchema,
  ServeSessionHotReloadRequestSchema,
  ServeSessionResetRequestSchema,
  ServeSessionStartRequestSchema,
  ServeSessionStopRequestSchema,
  SessionStopResultSchema,
} from "@positive-energy/revit-client/operator-protocol";
import {
  CloudDownloadInputSchema,
  DocsCloseInputSchema,
  DocsOpenInputSchema,
  DocsReloadInputSchema,
  DocsSaveInputSchema,
  ERROR_CODES,
} from "@positive-energy/revit-client/protocol";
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
  PE_TOOLS_PRODUCT_ID,
  RevitOperatorClient,
  type RevitOperatorService,
} from "./revit-transport.ts";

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

const expectedProcessSchema = z.object({
  pid: z.number().int(),
  startTimeUtcTicks: z.string().optional(),
  executablePath: z.string().optional(),
});

const stepCommonFields = {
  document: documentActTargetSchema.optional(),
  process: z.object({ pid: z.number().int(), processStartUtc: z.string() }).optional(),
  expectedProcess: expectedProcessSchema.optional(),
};

const stepEnvelopeSchema = z.object({
  rpc: z.string().min(1),
  ...stepCommonFields,
});

const operatorStepInput = z.discriminatedUnion("rpc", [
  z.object({
    rpc: z.literal("session.start"),
    params: ServeSessionStartRequestSchema,
    ...stepCommonFields,
  }),
  z.object({
    rpc: z.literal("session.stop"),
    params: ServeSessionStopRequestSchema,
    ...stepCommonFields,
  }),
  z.object({
    rpc: z.literal("session.reset"),
    params: ServeSessionResetRequestSchema,
    ...stepCommonFields,
  }),
  z.object({
    rpc: z.literal("session.hr"),
    params: ServeSessionHotReloadRequestSchema,
    ...stepCommonFields,
  }),
  z.object({
    rpc: z.literal("docs.open"),
    pipeName: z.string().min(1),
    params: DocsOpenInputSchema,
    ...stepCommonFields,
  }),
  z.object({
    rpc: z.literal("docs.close"),
    pipeName: z.string().min(1),
    params: DocsCloseInputSchema,
    ...stepCommonFields,
  }),
  z.object({
    rpc: z.literal("docs.save"),
    pipeName: z.string().min(1),
    params: DocsSaveInputSchema,
    ...stepCommonFields,
  }),
  z.object({
    rpc: z.literal("docs.reload"),
    pipeName: z.string().min(1),
    params: DocsReloadInputSchema,
    ...stepCommonFields,
  }),
  z.object({
    rpc: z.literal("cloud.download"),
    pipeName: z.string().min(1),
    params: CloudDownloadInputSchema,
    ...stepCommonFields,
  }),
  z.object({
    rpc: z.literal("seat.dismiss"),
    params: SeatDialogDismissRequestSchema,
    ...stepCommonFields,
  }),
  z.object({
    rpc: z.literal("seat.press"),
    params: SeatDialogPressRequestSchema,
    ...stepCommonFields,
  }),
  z.object({
    rpc: z.literal("sessions.list"),
    params: z.unknown().optional(),
    ...stepCommonFields,
  }),
]);

const PRE_EFFECT_REFUSAL_CODES: ReadonlySet<string> = new Set([
  ERROR_CODES.FENCE_REQUIRED,
  ERROR_CODES.DOC_FENCE_MISMATCH,
  ERROR_CODES.DOCUMENT_NOT_FOUND,
  ERROR_CODES.CENTRAL_MODEL_GUARD,
  ERROR_CODES.DOC_UNSYNCED_HELD,
  ERROR_CODES.DOC_UPGRADE_REFUSED,
  ERROR_CODES.DOC_MISSING_LINKS,
  ERROR_CODES.INVALID_REQUEST,
  ERROR_CODES.STALE_OBSERVATION,
  ERROR_CODES.ELEVATED_WINDOW_REFUSED,
  ERROR_CODES.USER_OWNED_SESSION,
  ERROR_CODES.SEAT_BUSY,
  ERROR_CODES.SEAT_LOCKED,
  ERROR_CODES.OP_NOT_FOUND,
  ERROR_CODES.UNAUTHORIZED,
  ERROR_CODES.PIPE_ACCESS_DENIED,
]);

export function classifyOperatorRpcFailure(error: unknown, requestId: string): AttemptOutcome {
  if (error instanceof RevitRequestNotSentError) {
    return { kind: "refused", message: error.message };
  }
  if (error instanceof RevitAgentRpcError) {
    if (error.opEnvelope) {
      return classifyOpEnvelope(error.opEnvelope, { requestId }).outcome;
    }
    if (error.peError && PRE_EFFECT_REFUSAL_CODES.has(error.peError.code)) {
      return { kind: "refused", message: error.peError.message || error.message };
    }
  }
  const message = error instanceof Error ? error.message : String(error);
  for (const code of PRE_EFFECT_REFUSAL_CODES) {
    if (message.includes(code)) {
      return { kind: "refused", message };
    }
  }
  return { kind: "unknown", dispatched: true, message };
}

type TeardownTarget = {
  readonly launchId?: string;
  readonly expectedProcess?: z.infer<typeof expectedProcessSchema>;
};

export interface RevitOperatorStepOptions {
  readonly verifyDocumentFence?: (
    process: { readonly pid: number; readonly processStartUtc: string },
    document: DocumentActTarget,
  ) => Effect.Effect<void, { readonly message: string }>;
}

const reconcileTeardown = (
  operator: RevitOperatorService,
  target: TeardownTarget,
  fallbackMessage: string,
): Effect.Effect<AttemptOutcome> =>
  Effect.tryPromise({
    try: async (signal): Promise<AttemptOutcome> => {
      let proc = target.expectedProcess;
      if (!proc && target.launchId) {
        const obs = await operator.getSessionStatus(target.launchId, undefined, signal);
        if (obs.process) {
          proc = {
            pid: obs.process.pid,
            startTimeUtcTicks: obs.process.startTimeUtcTicks,
            ...(obs.process.executablePath ? { executablePath: obs.process.executablePath } : {}),
          };
        }
      }
      if (!proc) return { kind: "unknown", dispatched: true, message: fallbackMessage };
      const verified = await operator.verifyProcess(
        {
          pid: proc.pid,
          expectedStartTimeUtcTicks: proc.startTimeUtcTicks ?? null,
          expectedExecutablePath: proc.executablePath ?? null,
        },
        signal,
      );
      if (!verified.alive || !verified.matched) {
        return {
          kind: "succeeded",
          result: {
            ...(target.launchId ? { launchId: target.launchId } : {}),
            processStop: {
              wasAlive: true,
              exitedCleanly: false,
              killed: true,
              confirmedDead: true,
            },
            verified,
          },
        };
      }
      return {
        kind: "failed",
        status: 409,
        message: "Revit process is still alive after teardown.",
        payload: { verified },
      };
    },
    catch: (error) => (error instanceof Error ? error.message : String(error)),
  }).pipe(
    Effect.catch((msg) =>
      Effect.succeed<AttemptOutcome>({
        kind: "unknown",
        dispatched: true,
        message: `${fallbackMessage} (${msg})`,
      }),
    ),
  );

export function makeRevitOperatorStep(
  operator?: RevitOperatorService,
  options?: RevitOperatorStepOptions,
  kind = "pe-revit-operator",
): StepContribution {
  const teardownTargets = new Map<string, TeardownTarget>();

  const dispatch = Effect.fn("DesktopRevitOperatorStep.dispatch")(function* (step: {
    readonly requestId: string;
    readonly key: string;
    readonly input: unknown;
  }): Effect.fn.Return<AttemptOutcome> {
    const envelope = stepEnvelopeSchema.safeParse(step.input);
    if (!envelope.success)
      return { kind: "refused", message: "Invalid Revit operator step input." };
    const { document, process: proc, expectedProcess } = envelope.data;
    if (document || proc) {
      if (!document || !proc || !options?.verifyDocumentFence)
        return {
          kind: "refused",
          message: "Document and process fence verification is required before running this step.",
        };
      const fenced = yield* options.verifyDocumentFence(proc, document).pipe(Effect.result);
      if (fenced._tag === "Failure") return { kind: "refused", message: fenced.failure.message };
    }
    const parsed = operatorStepInput.safeParse(step.input);
    if (!parsed.success) return { kind: "refused", message: "Invalid Revit operator step input." };
    if (!operator)
      return {
        kind: "refused",
        message: "Revit operator stdio client is unavailable.",
      };
    const input = parsed.data;
    const teardownTarget: TeardownTarget | undefined =
      input.rpc === "session.stop"
        ? { launchId: input.params.launchId, expectedProcess }
        : undefined;
    if (teardownTarget) teardownTargets.set(step.requestId, teardownTarget);

    const call = yield* Effect.tryPromise({
      try: (signal): Promise<unknown> => {
        switch (input.rpc) {
          case "session.start":
            return operator.startSession(input.params, signal);
          case "session.stop":
            return operator.stopSession(input.params, signal);
          case "session.reset":
            return operator.resetSession(input.params, signal);
          case "session.hr":
            return operator.hotReloadSession(input.params, signal);
          case "docs.open":
            return operator
              .forPipe(input.pipeName, PE_TOOLS_PRODUCT_ID)
              .openDocument(input.params, { requestId: step.requestId, signal });
          case "docs.close":
            return operator
              .forPipe(input.pipeName, PE_TOOLS_PRODUCT_ID)
              .closeDocument(input.params, { requestId: step.requestId, signal });
          case "docs.save":
            return operator
              .forPipe(input.pipeName, PE_TOOLS_PRODUCT_ID)
              .saveDocument(input.params, { requestId: step.requestId, signal });
          case "docs.reload":
            return operator
              .forPipe(input.pipeName, PE_TOOLS_PRODUCT_ID)
              .reloadDocument(input.params, { requestId: step.requestId, signal });
          case "cloud.download":
            return operator
              .forPipe(input.pipeName, PE_TOOLS_PRODUCT_ID)
              .downloadCloudVersion(input.params, { requestId: step.requestId, signal });
          case "seat.dismiss":
            return operator.seatDismiss(input.params, signal);
          case "seat.press":
            return operator.seatPress(input.params, signal);
          case "sessions.list":
            return operator.listSessions(undefined, signal);
        }
      },
      catch: (error) => error,
    }).pipe(Effect.result);

    if (call._tag === "Failure") {
      const classified = classifyOperatorRpcFailure(call.failure, step.requestId);
      if (classified.kind === "refused" || classified.kind === "failed") {
        return classified;
      }
      if (teardownTarget) {
        const msg = call.failure instanceof Error ? call.failure.message : String(call.failure);
        return yield* reconcileTeardown(operator, teardownTarget, msg);
      }
      return classified;
    }
    if (input.rpc === "session.hr") {
      const hrParsed = HotReloadOutcomeSchema.safeParse(call.success);
      if (!hrParsed.success || !hrParsed.data.applied) {
        const detail = hrParsed.success
          ? hrParsed.data.reasons?.filter(Boolean).join("; ") ||
            "Revit hot reload did not apply changes."
          : "Revit hot reload returned an invalid outcome.";
        return {
          kind: "failed",
          status: 409,
          message: detail,
          payload: call.success,
        };
      }
    }
    if (input.rpc === "session.stop") {
      const stopParsed = SessionStopResultSchema.safeParse(call.success);
      if (!stopParsed.success || stopParsed.data.processStop.confirmedDead !== true) {
        return {
          kind: "failed",
          status: 409,
          message: "Revit teardown did not confirm process exit.",
          payload: call.success,
        };
      }
    }
    if (input.rpc === "seat.dismiss" || input.rpc === "seat.press") {
      const seatParsed = SeatActionResultSchema.safeParse(call.success);
      if (
        !seatParsed.success ||
        (!seatParsed.data.ok && seatParsed.data.outcome !== "press-unconfirmed")
      ) {
        return {
          kind: "failed",
          status: 409,
          message: seatParsed.success
            ? (seatParsed.data.detail ?? `Seat action failed (${seatParsed.data.outcome}).`)
            : "Seat action returned an invalid result.",
          payload: call.success,
        };
      }
    } else if (
      typeof call.success === "object" &&
      call.success !== null &&
      "ok" in call.success &&
      (call.success as { readonly ok?: unknown }).ok === false
    ) {
      const detail =
        "detail" in call.success &&
        typeof (call.success as { detail?: unknown }).detail === "string"
          ? (call.success as { detail: string }).detail
          : "message" in call.success &&
              typeof (call.success as { message?: unknown }).message === "string"
            ? (call.success as { message: string }).message
            : `Revit operator step '${input.rpc}' returned ok: false.`;
      return {
        kind: "failed",
        status: 409,
        message: detail,
        payload: call.success,
      };
    }
    return { kind: "succeeded", result: call.success };
  });

  const opState = Effect.fn("DesktopRevitOperatorStep.opState")(function* (
    requestId: string,
  ): Effect.fn.Return<AttemptOutcome> {
    if (!operator)
      return {
        kind: "unknown",
        dispatched: true,
        message: "Revit operator stdio client is unavailable.",
      };
    const teardownTarget = teardownTargets.get(requestId);
    if (teardownTarget) {
      return yield* reconcileTeardown(
        operator,
        teardownTarget,
        "Teardown RPC was interrupted before returning.",
      );
    }
    const claim = yield* Effect.tryPromise({
      try: async (signal) => {
        try {
          return await operator.reconcileClaim(PE_TOOLS_PRODUCT_ID, requestId, undefined, signal);
        } catch {
          return await operator.getClaim(PE_TOOLS_PRODUCT_ID, requestId, undefined, signal);
        }
      },
      catch: (error) => (error instanceof Error ? error.message : String(error)),
    }).pipe(Effect.result);
    if (claim._tag === "Failure")
      return { kind: "unknown", dispatched: true, message: claim.failure };
    return classifyOpEnvelope(claim.success, { requestId }).outcome;
  });

  const cancel = Effect.fn("DesktopRevitOperatorStep.cancel")(function* (_requestId: string) {
    return;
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
  readonly revitStepOptions?: RevitOperatorStepOptions;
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
): Layer.Layer<HostContributions, never, RhvacRunner | RevitOperatorClient> {
  return Layer.effect(
    HostContributions,
    Effect.gen(function* () {
      const runner = yield* RhvacRunner;
      const operator = yield* RevitOperatorClient;
      return {
        routes: options.routes ?? [],
        steps: [
          ...(options.steps ?? [makeRevitOperatorStep(operator, options.revitStepOptions)]),
          rhvacStep(runner),
        ],
      };
    }),
  );
}
