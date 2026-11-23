export const title = "Pea view lease and Page commit";

const commandState = ({ command, published, pendingIds }) => {
  if ((pendingIds?.length ?? pendingIds?.size ?? 0) > 1) return "Overlapping edits";
  const { stage, result } = command;
  if (result !== "none") {
    return {
      rendered: "Render confirmed",
      refused: "Edit refused",
      stale: "View changed",
      expired: stage === "committed" ? "Wait expired before render confirmation" : "Wait expired",
    }[result];
  }

  if (stage === "committed") {
    const { context, page, facts } = command.commit.view;
    const publishedCommit =
      context === published.context && page === published.page && facts === published.facts;
    return publishedCommit ? "Postimage published" : "React committed";
  }

  return {
    none: "Ready",
    dispatched: "Edit sent",
    reduced: "Page edited",
    refusing: "Refusal pending",
  }[stage];
};

export const state = ({ leases }) => ({
  "First view": leases.ID1.ticks > 0 ? "Lease held" : "No lease",
  "First command": commandState(leases.ID1),
  "Second view": leases.ID2.ticks > 0 ? "Lease held" : "No lease",
  "Second command": commandState(leases.ID2),
});

export function step(action, from, to) {
  // TLC labels the state-dependent mount and ack quantifiers as Next.
  if (action === "Mount" || (action === "Next" && from.mounts !== to.mounts)) {
    return "Browser publishes a lease";
  }
  if (action === "Ack" || action === "Next") {
    const instance = Object.keys(to.leases).find(
      (id) => from.leases[id].command.result !== to.leases[id].command.result,
    );
    if (!instance) return null;
    return {
      rendered: "Host confirms the render",
      refused: "Host accepts the refusal",
      stale: "Host settles the mismatched reply",
    }[to.leases[instance].command.result];
  }

  return (
    {
      Heartbeat: "Browser renews the lease",
      Remove: "Browser releases the lease",
      LeaseTick: "Lease expires",
      CommandTimeout: "Host stops waiting",
      Dispatch: "Pea sends an edit",
      ReducerCommit: "Browser edits the Page",
      RefuseIntent: "Browser declines the edit",
      ReactCommit: "React commits the Page",
      UserCommit: "Browser changes the view",
      PublishView: "Browser publishes the view",
    }[action] ?? null
  );
}
