import { nativeProcessSchema, type NativeProcess } from "@pe/host-contracts/agent";
import { computeBridgeSessionId } from "@pe/host-contracts/contracts";
import { sessionListArgv } from "@pe/host-contracts/pe-revit-contract";
import { Refused, RevitFleet, type Dispatched } from "@pe/host-core";
import { Effect } from "effect";
import { z } from "zod";
import { DesktopHostConfig } from "./desktop-config.ts";
import { sdkEnvelope } from "./local/sdk-cli-step.ts";

export type { NativeProcess } from "@pe/host-contracts/agent";

const originalProcessResult = z.object({
  sessions: z.tuple([
    z.object({
      case: z.enum(["controlled-active", "observed-active"]),
      process: nativeProcessSchema,
    }),
  ]),
});

/** SDK process start has more precision than the fleet's millisecond selector. */
export const readOriginalProcess = Effect.fn("NativeReceipts.readOriginalProcess")(function* (
  pid: number,
  start: number | string,
) {
  const config = yield* DesktopHostConfig;
  const envelope = yield* sdkEnvelope<unknown>(config, sessionListArgv({ pid }), "2 minutes");
  const parsed = originalProcessResult.safeParse(envelope.result);
  const process = parsed.data?.sessions[0].process;
  if (
    envelope.exitCode !== 0 ||
    envelope.diagnostics.length ||
    !process ||
    process.pid !== pid ||
    (typeof start === "string"
      ? process.processStartUtc !== start
      : Date.parse(process.processStartUtc) !== start)
  )
    return yield* new Refused({
      problem: "native.process-unverified",
      message: "Cannot prove the original Revit process incarnation.",
      status: 409,
    });
  return process;
});

/** Observe an exact live incarnation. The journal owns recovery and terminal receipt writes. */
export const readNativeReceipt = Effect.fn("NativeReceipts.readNativeReceipt")(function* (
  requestId: string,
  original: NativeProcess,
): Effect.fn.Return<Dispatched, never, RevitFleet> {
  const fleet = yield* RevitFleet;
  const start = Date.parse(original.processStartUtc);
  const { sessions } = yield* fleet.roster;
  const sessionId = Number.isFinite(start)
    ? yield* Effect.promise(() =>
        computeBridgeSessionId({
          processId: original.pid,
          processStartUtcUnixMs: start,
        }),
      )
    : null;
  const session = sessions.find(
    (entry) =>
      entry.sessionId === sessionId &&
      entry.process.id === original.pid &&
      entry.process.startUtcUnixMs === start,
  );
  if (!session)
    return {
      outcome: {
        kind: "unknown",
        dispatched: true,
        message: "The original Revit process is unavailable for receipt verification.",
      },
      ranOn: null,
      evidence: null,
    };
  return yield* fleet.opState(session.sessionId, requestId);
});
