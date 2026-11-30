import { Effect } from "effect";
import type { ActionJournal } from "./action-journal.ts";
import { BridgeError } from "@pe/host-internal/dispatch";
import type { RevitBridge } from "@pe/host-internal/bridge";
import { onRevoke, onPagePinRevoke } from "./control.ts";
import { sameOpenFence, type DocumentActTarget } from "@pe/agent-contracts";

/** Removing a human-added target retires work queued under it; dispatched work keeps its result. */
export function bindRevoke(owner: ActionJournal, bridge: RevitBridge["Service"]) {
  let active = true;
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
  const sweep = (ownerKey: string, lifetime: DocumentActTarget) => {
    const requests = owner.list().then((rows) =>
      active
        ? rows.flatMap((row) => {
            const basis = row.basis;
            const matches =
              basis?.kind === "grant" &&
              basis.thread === ownerKey &&
              basis.lifetime.key === lifetime.key &&
              sameOpenFence(basis.lifetime.fence, lifetime.fence);
            if (row.state !== "running" || !matches) return [];
            return row.steps
              .filter((step) => step.kind === "native" && step.state === "running")
              .map((step) => step.id);
          })
        : [],
    );
    cancel(requests);
  };
  const unbind = onRevoke(sweep);
  // Move the fence; queued Page calls re-check the pin and refuse in the person's words.
  const unbindPage = onPagePinRevoke(() => cancel(Promise.resolve([])));
  return () => {
    active = false;
    unbind();
    unbindPage();
  };
}
