import { type NativeProcess } from "@pe/host-contracts/agent";
import { parseProcessStartUtcToTicks } from "@pe/host-contracts/node/service-identity";
import type { PublicSessionObservation } from "@pe/host-contracts/pe-revit-contract";
import { defineCommand, Refused, type Command as CoreCommand } from "@pe/host-core";
import { productRefusal, productTry, stepResult } from "@pe/host-internal/product-command";
import { commands } from "@pe/product-catalog/actions";
import { Effect, Option } from "effect";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { resolveDesktopHostConfig, type DesktopHostConfigValue } from "../desktop-config.ts";
import { MachineOwner, sessionMayBeLive } from "../machine.ts";
import {
  type InstancesActionDependencies,
  requireOperator,
  operatorCall,
  runOperatorStep,
  recoverControlStep,
} from "./operator.ts";
import { controlDocument, processGone, type ControlPrepared, bindControl } from "./lifecycle.ts";
import { bindDiscard, didNotClose, discardReceipt } from "./recovery.ts";
import { bindAnswer, answerDialog } from "./seat-lease.ts";
import { planLaunch, bindLaunch, startSession, openDocument } from "./open.ts";

export function instancesExecutors(
  deps: InstancesActionDependencies = {},
): Record<string, CoreCommand<any, any>> {
  let cachedConfig: DesktopHostConfigValue | undefined = deps.config;
  const getConfig = (): DesktopHostConfigValue => (cachedConfig ??= resolveDesktopHostConfig());

  return {
    "instances.restart": defineCommand(
      { key: "instances.restart", input: commands["instances.restart"].input },
      {
        bind: (input, ctx) =>
          Effect.flatMap(requireOperator(deps), (operator) =>
            bindControl(getConfig(), operator, ctx, input, input.session, undefined, true),
          ),
        run: (p, step) =>
          runOperatorStep(
            step,
            "instances.restart",
            {
              rpc: "session.reset",
              params: {
                launchId: p.target.launchId,
                unsavedPolicy: p.input.unsaved,
                reopenDocuments: true,
              },
            },
            p.stepId,
          ).pipe(Effect.map((result) => ({ result }))),
        recover: recoverControlStep,
      },
    ),

    "instances.reset": defineCommand(
      { key: "instances.reset", input: commands["instances.reset"].input },
      {
        bind: (input, ctx) =>
          Effect.flatMap(requireOperator(deps), (operator) =>
            bindDiscard(
              getConfig(),
              operator,
              ctx,
              input,
              input.session,
              input.unsaved === "discard",
            ),
          ),
        run: (p, step) =>
          runOperatorStep(
            step,
            "instances.reset",
            {
              rpc: "session.reset",
              params: {
                launchId: p.target.launchId,
                unsavedPolicy: p.input.unsaved,
                ...(p.input.release ? { releaseSeat: p.input.release === "all" } : {}),
              },
              ...(p.openDocuments ? { openDocuments: p.openDocuments } : {}),
            },
            p.stepId,
          ).pipe(Effect.map((result) => discardReceipt(result, p.openDocuments))),
        recover: recoverControlStep,
      },
    ),

    "instances.stop": defineCommand<
      z.output<(typeof commands)["instances.stop"]["input"]>,
      | ControlPrepared<z.output<(typeof commands)["instances.stop"]["input"]>>
      | { readonly gone: NativeProcess; readonly stepId: string }
    >(
      { key: "instances.stop", input: commands["instances.stop"].input },
      {
        bind: (input, ctx) =>
          Effect.gen(function* () {
            const config = getConfig();
            const operator = yield* requireOperator(deps);
            const sessions = yield* operatorCall((signal) =>
              operator.listSessions(undefined, signal),
            ).pipe(
              Effect.timeout("15 seconds"),
              Effect.mapError((error) =>
                error instanceof Refused
                  ? error
                  : productRefusal("Lifecycle census timed out", "sdk.census", 504),
              ),
            );
            const selectionHeld = sessions.some((obs) => {
              if (!sessionMayBeLive(obs)) return false;
              const sel = input.session.selection;
              return "id" in sel ? obs.launchId === sel.id : obs.process?.pid === sel.pid;
            });
            if (!selectionHeld && processGone(sessions, input.session.process)) {
              return {
                prepared: {
                  gone: input.session.process as NativeProcess,
                  stepId: randomUUID(),
                },
                target: ctx.target,
                claims: [],
                consumes: [],
                footprint: [],
              };
            }
            const discards = input.force && input.unsaved === "discard";
            const bound = yield* bindDiscard(config, operator, ctx, input, input.session, discards);
            const answers = bound.consumes.some((item) => item.kind === "census");
            if (!input.force || !answers || (yield* didNotClose(ctx, input.session.process)))
              return bound;
            Option.getOrUndefined(yield* Effect.serviceOption(MachineOwner))?.notify();
            return yield* productRefusal(
              "Revit answers again, so nothing was stopped. Stop it normally: save first, or discard edits.",
            );
          }),
        run: (p, step) => {
          if ("gone" in p) {
            return runOperatorStep<readonly PublicSessionObservation[]>(
              step,
              "instances.stop.gone",
              { rpc: "sessions.list", params: {} },
              p.stepId,
            ).pipe(
              Effect.tap((sessions) =>
                productTry("sdk.stop", () => {
                  if (!processGone(sessions, p.gone))
                    throw productRefusal("The SDK cannot confirm the session is gone");
                }),
              ),
              Effect.as({ result: { state: "ok", phase: "already-gone" } }),
            );
          }
          const startTimeUtcTicks = parseProcessStartUtcToTicks(p.target.process.processStartUtc);
          return runOperatorStep(
            step,
            "instances.stop",
            {
              rpc: "session.stop",
              params: {
                launchId: p.target.launchId,
                unsavedPolicy: p.input.unsaved,
                force: p.input.force,
              },
              expectedProcess: {
                pid: p.target.process.pid,
                ...(startTimeUtcTicks ? { startTimeUtcTicks } : {}),
                ...(p.target.process.executable
                  ? { executablePath: p.target.process.executable }
                  : {}),
              },
              ...(p.openDocuments ? { openDocuments: p.openDocuments } : {}),
            },
            p.stepId,
          ).pipe(Effect.map((result) => discardReceipt(result, p.openDocuments)));
        },
        recover: (p, recovery) =>
          "gone" in p
            ? recoverControlStep(p, recovery).pipe(
                Effect.tap(({ result }) =>
                  productTry("sdk.stop", () => {
                    if (!processGone(result as readonly PublicSessionObservation[], p.gone))
                      throw productRefusal("The SDK cannot confirm the session is gone");
                  }),
                ),
                Effect.as({ result: { state: "ok", phase: "already-gone" } }),
              )
            : Effect.gen(function* () {
                const finalStep = yield* recovery.contributedOpState("pe-sdk-operator", p.stepId);
                if (finalStep.outcome.kind !== "unknown") {
                  return { result: yield* stepResult({ ...finalStep, stepId: p.stepId }) };
                }
                const operator = yield* requireOperator(deps);
                const startTimeUtcTicks = parseProcessStartUtcToTicks(
                  p.target.process.processStartUtc,
                );
                const verified = yield* operatorCall((signal) =>
                  operator.verifyProcess(
                    {
                      pid: p.target.process.pid,
                      expectedStartTimeUtcTicks: startTimeUtcTicks ?? null,
                      expectedExecutablePath: p.target.process.executable ?? null,
                    },
                    signal,
                  ),
                );
                if (!verified.alive || !verified.matched) {
                  return {
                    result: {
                      launchId: p.target.launchId,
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
                return yield* productRefusal(
                  "Revit process is still alive after interrupted teardown.",
                  "session.stop-failed",
                );
              }),
      },
    ),

    "instances.close": defineCommand(
      { key: "instances.close", input: commands["instances.close"].input },
      {
        bind: (input, ctx) =>
          Effect.flatMap(requireOperator(deps), (operator) =>
            bindControl(getConfig(), operator, ctx, input, input.session, input.document, true),
          ),
        run: (p, step) => {
          if (!p.target.pipeName)
            return Effect.fail(productRefusal("Target Revit session has no ready pipe."));
          const liveDoc = controlDocument(p.documents, p.input.document);
          if (!liveDoc)
            return Effect.fail(
              productRefusal(
                "The observed SDK open fence for close is unavailable.",
                "stale-fence",
              ),
            );
          return runOperatorStep(
            step,
            "instances.close",
            {
              rpc: "docs.close",
              pipeName: p.target.pipeName,
              document: p.input.document,
              process: p.target.process,
              params: {
                documentKeyId: p.input.document.key,
                saveChanges: p.input.unsaved === "keep",
                expectedFence: liveDoc.fence,
              },
            },
            p.stepId,
          ).pipe(Effect.map((result) => ({ result })));
        },
        recover: recoverControlStep,
      },
    ),

    "instances.save": defineCommand(
      { key: "instances.save", input: commands["instances.save"].input },
      {
        bind: (input, ctx) =>
          Effect.gen(function* () {
            const operator = yield* requireOperator(deps);
            const binding = yield* bindControl(
              getConfig(),
              operator,
              ctx,
              input,
              input.session,
              input.document,
              true,
            );
            if (input.to.kind !== "save-as") return binding;
            return {
              ...binding,
              footprint: [...binding.footprint, { kind: "file" as const, path: input.to.out }],
            };
          }),
        run: (p, step) => {
          if (!p.target.pipeName)
            return Effect.fail(productRefusal("Target Revit session has no ready pipe."));
          const { document, to, release } = p.input;
          const liveDoc = controlDocument(p.documents, document);
          if (!liveDoc)
            return Effect.fail(
              productRefusal("The observed SDK open fence for save is unavailable.", "stale-fence"),
            );
          const mode =
            to.kind === "save-as"
              ? "save-as"
              : to.kind === "central"
                ? "sync-to-central"
                : "in-place";
          return runOperatorStep(
            step,
            "instances.save",
            {
              rpc: "docs.save",
              pipeName: p.target.pipeName,
              document,
              process: p.target.process,
              params: {
                documentKeyId: document.key,
                mode,
                expectedFence: liveDoc.fence,
                ...(release !== undefined ? { relinquishAll: release === "all" } : {}),
                ...(to.kind === "save-as"
                  ? { targetPath: to.out, saveAsWorksets: to.worksets === "preserve" }
                  : {}),
                ...(to.kind === "central" && to.comment ? { syncComment: to.comment } : {}),
              },
            },
            p.stepId,
          ).pipe(Effect.map((result) => ({ result })));
        },
        recover: recoverControlStep,
      },
    ),

    "instances.answer": defineCommand(
      { key: "instances.answer", input: commands["instances.answer"].input },
      {
        bind: (input, ctx) =>
          Effect.flatMap(requireOperator(deps), (operator) =>
            bindAnswer(operator, getConfig(), ctx, input),
          ),
        run: (input, step) =>
          Effect.flatMap(requireOperator(deps), (operator) =>
            answerDialog(operator, getConfig(), input, step),
          ),
      },
    ),

    "instances.start": defineCommand(
      { key: "instances.start", input: commands["instances.start"].input },
      {
        bind: (input, ctx) => bindLaunch(getConfig(), ctx, deps, input, null),
        run: (p, step) => startSession(step, p),
      },
    ),

    "instances.plan-open": defineCommand(
      { key: "instances.plan-open", input: commands["instances.plan-open"].input },
      {
        bind: (input, ctx) =>
          Effect.flatMap(requireOperator(deps), (operator) =>
            planLaunch(getConfig(), operator, ctx, input).pipe(
              Effect.map(({ plan: { id, says } }) => ({
                prepared: { id, says },
                target: ctx.target,
                claims: [],
                consumes: [],
                footprint: [],
              })),
            ),
          ),
        run: (plan) => Effect.succeed({ result: plan }),
      },
    ),

    "instances.open": defineCommand(
      { key: "instances.open", input: commands["instances.open"].input },
      {
        bind: (input, ctx) =>
          Effect.flatMap(requireOperator(deps), (operator) =>
            planLaunch(getConfig(), operator, ctx, input).pipe(
              Effect.flatMap((planned) =>
                bindLaunch(getConfig(), ctx, deps, planned.start, planned),
              ),
            ),
          ),
        run: (p, step) =>
          Effect.flatMap(requireOperator(deps), (operator) => openDocument(operator, p, step)),
      },
    ),
  };
}
