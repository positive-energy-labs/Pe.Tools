import { type DocumentActTarget, type RefusalCode } from "@pe/host-contracts/agent";
import { Refused, type StepRecovery, type StepRunner } from "@pe/host-core";
import { productRefusal, stepResult } from "@pe/host-internal/product-command";
import { Effect, Option } from "effect";
import { type DesktopHostConfigValue } from "../desktop-config.ts";
import { RevitOperatorClient, type RevitOperatorService } from "../local/revit-transport.ts";

export type InstancesActionDependencies = {
  config?: DesktopHostConfigValue;
  operator?: RevitOperatorService;
  peaWork?: string;
};

export const requireOperator = (deps: InstancesActionDependencies) =>
  Effect.gen(function* () {
    if (deps.operator) return deps.operator;
    const fromCtx = yield* Effect.serviceOption(RevitOperatorClient);
    if (Option.isSome(fromCtx)) return fromCtx.value;
    return yield* productRefusal(
      "Revit operator stdio client is unavailable.",
      "sdk.unavailable",
      503,
    );
  });

export const operatorCall = <T>(
  run: (signal: AbortSignal) => Promise<T>,
  problem: RefusalCode = "sdk.read",
): Effect.Effect<T, Refused> =>
  Effect.tryPromise({
    try: run,
    catch: (error) =>
      productRefusal(error instanceof Error ? error.message : String(error), problem, 503),
  });

export const runOperatorStep = <T = unknown>(
  step: StepRunner,
  key: string,
  input: {
    readonly rpc:
      | "session.start"
      | "session.stop"
      | "session.reset"
      | "docs.open"
      | "docs.close"
      | "docs.save"
      | "docs.reload"
      | "cloud.download"
      | "seat.dismiss"
      | "seat.press"
      | "sessions.list";
    readonly pipeName?: string;
    readonly params: unknown;
    readonly document?: DocumentActTarget;
    readonly process?: { readonly pid: number; readonly processStartUtc: string };
    readonly expectedProcess?: {
      readonly pid: number;
      readonly startTimeUtcTicks?: string;
      readonly executablePath?: string;
    };
    readonly copy?: CopyEvidence;
    readonly openDocuments?: string;
    readonly says?: string;
  },
  requestId?: string,
): Effect.Effect<T, Refused> =>
  step.contributed({ kind: "pe-sdk-operator", key, input, requestId }).pipe(
    Effect.flatMap(stepResult),
    Effect.map((v) => v as T),
  );

export const recoverControlStep = (p: { readonly stepId: string }, recovery: StepRecovery) =>
  Effect.gen(function* () {
    const finalStep = yield* recovery.contributedOpState("pe-sdk-operator", p.stepId);
    const result = yield* stepResult({ ...finalStep, stepId: p.stepId });
    return { result };
  });

export type CopyEvidence = { path: string; sha256: string; bytes: number; storageId?: string };
