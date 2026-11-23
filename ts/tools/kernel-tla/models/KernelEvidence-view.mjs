export const title = "Evidence admission, delivery, and refresh";

export const state = ({ wire, pub, flight, history }) => ({
  Readings: wire.hidden
    ? "Page hidden"
    : wire.opening > 0
      ? wire.source > 0
        ? "Replacing connection"
        : "Opening connection"
      : wire.source === wire.observationEpoch && !wire.retired
        ? "Current connection"
        : wire.source > 0 && !wire.retired
          ? "Observations fenced"
          : "Awaiting connection",
  "Ordered events": wire.tail.gap ? "Gap queued" : wire.tail.queued ? "Event queued" : "Empty",
  Publication: {
    absent: "No subscription slot",
    refresh: pub.slot.reading === "unknown" ? "Unknown, needs refresh" : "Needs refresh",
    reading: "Acquiring evidence",
    buffered: "Evidence queued",
    ready: "Current Value",
  }[pub.slot.phase],
  "Read flight": {
    idle: "Idle",
    running: flight.dirty ? "Invalidated in flight" : "Running",
    aborted: "Last lease released",
    terminal: flight.result === "aborted" ? "Abort settled" : "Read settled",
  }[flight.phase],
  History:
    history.requested > history.applied
      ? "List requested for " + history.document
      : { none: "No list", rows: "List current", error: "List request failed" }[history.result],
  "History shown": history.appliedDoc === "NONE" ? "No document" : history.appliedDoc,
});

export function step(action, from, to) {
  // TLC labels the state-dependent mint quantifier as Next.
  if (
    action === "Next" &&
    Object.keys(to.pub.minted).some((id) => from.pub.minted[id] !== to.pub.minted[id])
  ) {
    return "Browser reserves a generation";
  }
  if (action === "QueueEvent") {
    return to.wire.tail.gap ? "An ordered event is dropped" : "Host queues an event";
  }
  if (action === "FinishRead") {
    return to.pub.slot.phase === "buffered" ? "Host queues the result" : "Host discards the result";
  }
  if (action === "HistoryComplete") {
    return from.history.applied === to.history.applied
      ? "An older request finishes"
      : "The newest request finishes";
  }

  return (
    {
      OpenCandidate: "Browser opens a connection",
      OpenSource: "Connection becomes current",
      Fence: "Browser invalidates observations",
      HidePage: "Page is hidden",
      ShowPage: "Page is shown",
      PostSubscriptions: "Browser updates subscriptions",
      HostRetire: "Host retires the connection",
      SourceLost: "Browser loses the connection",
      SubscriptionsResult: "Host answers the subscription update",
      DeliverGap: "Host reports the gap",
      DeliverEvent: "Host delivers the event",
      Mint: "Browser reserves a generation",
      WaitCapacity: "Subscription waits for capacity",
      Release: "Browser releases the publication",
      ObserveSlot: "SSE attaches the subscription",
      StartRead: "HTTP starts the read",
      StartObserverRead: "Observer starts a read",
      JoinRead: "Another observer joins",
      ReleaseObserver: "Observer releases its lease",
      Invalidate: "Evidence becomes stale",
      ReadTerminal: "Read settles",
      SettleAborted: "Aborted read finishes",
      DrainRead: "Settled read is cleared",
      PruneTombstone: "Release fence is pruned",
      Deliver: "Browser receives evidence",
      Receipt: "Browser receives a receipt",
      HistoryStart: "Browser requests the history list",
    }[action] ?? null
  );
}
