import { dialogWords } from "@pe/host-contracts/agent";
import type { SeatActionResult } from "@pe/host-contracts/pe-revit-contract";
import { type BindContext, type StepRunner } from "@pe/host-core";
import { productIO, productRefusal } from "@pe/host-internal/product-command";
import { commands } from "@pe/product-catalog/actions";
import { Effect } from "effect";
import { z } from "zod";
import { type DesktopHostConfigValue } from "../desktop-config.ts";
import { type RevitOperatorService } from "../local/revit-transport.ts";
import { findRevit, readDialogs } from "../revit-dialogs.ts";
import { operatorCall, runOperatorStep } from "./operator.ts";
import { sameProcessStartUtc } from "./lifecycle.ts";

const acquireDialogSeat = Effect.fn("Instances.acquireDialogSeat")(function* (
  operator: RevitOperatorService,
  pid: number,
  hwndHex: string,
) {
  const lease = yield* operatorCall(
    (signal) =>
      operator.seatAcquire(
        {
          holder: "Pe.Tools",
          ttlSeconds: 30,
          targetPid: pid,
          targetHwndHex: hwndHex,
          indicatorLabel: "Pe.Tools",
        },
        signal,
      ),
    "seat.lease-refused",
  );
  if (!lease.leaseId || lease.revoked) {
    return yield* productRefusal(
      `Nothing was answered: ${lease.revokeReason ?? "the SDK granted no seat lease"}.`,
      "seat.lease-refused",
    );
  }
  return lease.leaseId;
});

const releaseDialogSeat = (operator: RevitOperatorService, leaseId: string) =>
  Effect.tryPromise({
    try: (signal) => operator.seatRelease(leaseId, signal),
    catch: (error) => (error instanceof Error ? error.message : String(error)),
  }).pipe(
    Effect.catch((msg) => Effect.logWarning(`Seat lease was not released: ${msg}`)),
    Effect.asVoid,
  );

type InstancesAnswer = z.output<(typeof commands)["instances.answer"]["input"]>;

export const bindAnswer = Effect.fn("Instances.bindAnswer")(function* (
  operator: RevitOperatorService,
  config: DesktopHostConfigValue,
  ctx: BindContext,
  input: InstancesAnswer,
) {
  const { selection, process: expected } = input.session;
  const { process, launchId } = yield* productIO("session.gone", () =>
    findRevit(operator, config, selection, AbortSignal.timeout(15_000)),
  );
  if (
    process.pid !== expected.pid ||
    !sameProcessStartUtc(process.processStartUtc, expected.processStartUtc)
  )
    return yield* productRefusal(
      `Nothing was answered: that Revit has ended and another took its place. Read op:instances.read ${JSON.stringify({ read: "dialogs", session: selection })} and send its process.`,
      "session.replaced",
    );
  const names = [`${process.pid}:${process.processStartUtc}`, ...(launchId ? [launchId] : [])];
  return {
    prepared: input,
    target: ctx.target,
    claims: [],
    consumes: [
      {
        kind: "incarnation" as const,
        probe: { target: ctx.target ?? { kind: "host" }, process },
        expected: true as const,
      },
    ],
    footprint: names.map((session) => ({ kind: "session" as const, session })),
  };
});

export const answerDialog = Effect.fn("Instances.answerDialog")(function* (
  operator: RevitOperatorService,
  config: DesktopHostConfigValue,
  input: InstancesAnswer,
  step: StepRunner,
) {
  const { pid } = input.session.process;
  const reading = `op:instances.read ${JSON.stringify({ read: "dialogs", session: { pid } })}`;
  const read = Effect.promise((signal) => readDialogs(operator, config, pid, signal));
  const before = yield* read;
  if (!before.dialogs)
    return yield* productRefusal(
      `Nothing was answered: ${before.dialogsUnread} Try ${reading} again.`,
      "session.dialogs-unread",
    );
  const window = before.dialogs.find((row) => Number(row.hwndHex) === Number(input.hwnd));
  if (!window)
    return yield* productRefusal(
      `Nothing was answered: window ${input.hwnd} is no longer open. ${
        before.dialogs.length
          ? `Open now: ${before.dialogs.map((row) => dialogWords([row])).join("; ")}.`
          : `This Revit has no dialog open. Read it again with ${reading}.`
      }`,
      "session.dialog-identity-stale",
    );
  const { hwndHex, title, bodyText, addin } = window;
  const params = { pid, hwndHex, expectedObservationDigest: window.observationDigest };
  const sent = yield* Effect.acquireUseRelease(
    acquireDialogSeat(operator, pid, hwndHex),
    (leaseId) =>
      runOperatorStep<SeatActionResult>(
        step,
        "instances.answer",
        "press" in input
          ? { rpc: "seat.press", params: { ...params, leaseId, buttonText: input.press } }
          : { rpc: "seat.dismiss", params: { ...params, leaseId, action: "close" } },
      ),
    (leaseId) => releaseDialogSeat(operator, leaseId),
  );
  const after = yield* read;
  return {
    result: {
      window: { hwndHex, title, bodyText, ...(addin && { addin }) },
      answer: "press" in input ? { pressed: input.press } : { closed: true },
      disappeared: sent.verifiedDisappeared === true,
      remaining: after.dialogs,
      remainingUnread: after.dialogsUnread,
    },
  };
});
