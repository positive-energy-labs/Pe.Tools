import { Effect } from "effect";
import { BridgeError } from "@pe/host-internal/dispatch";
import type { RevitBridge } from "@pe/host-internal/bridge";
import { onPagePinRevoke } from "./control.ts";

/** A changed Page pin fences its queued native work. */
export function bindRevoke(bridge: RevitBridge["Service"]) {
  const cancel = (requests: Promise<string[]>) => {
    const ids = Effect.tryPromise({
      try: () => requests,
      catch: (error) => new BridgeError(String(error), 503, { notDispatched: true }),
    });
    // The control callback has no caller fiber to inherit.
    // effect-edge: island, phase 5
    Effect.runFork(
      bridge
        .cancelQueued(ids)
        .pipe(Effect.catch((error) => Effect.logError("Target removal queue sweep failed", error))),
    );
  };
  // Move the fence; queued Page calls re-check the pin and refuse in the person's words.
  const unbindPage = onPagePinRevoke(() => cancel(Promise.resolve([])));
  return unbindPage;
}
