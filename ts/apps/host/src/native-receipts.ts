import type { NativeProcess } from "@pe/host-contracts/agent";
import { computeBridgeSessionId } from "@pe/host-contracts/contracts";
import { RevitFleet, type Dispatched } from "@pe/host-core";
import { Effect } from "effect";

export type { NativeProcess } from "@pe/host-contracts/agent";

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
