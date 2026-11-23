// Statechart view for KernelCommand (M5): the command row as the host sees it, beside the client outbox.
export const title = "One Pea apply: outbox, journal, settle";

const row = (v) => {
  if (v.down) return "Host down";
  const s = v.mem.state;
  if (s === "none") return v.discardCause === "none" ? "No row" : "Journal discarded";
  if (s !== "running") return s === "unknown" ? "Outcome unknown" : `Settled ${s}`;
  if (v.mem.step === "running") return "Sent to Revit";
  return v.mem.stage === "prepared" ? "Prepared" : "Admitted";
};

const client = (v) =>
  ({
    empty: v.sent ? "Done waiting" : "Not sent",
    pre: "Sent, no ack yet",
    post: "Acked, waiting",
  })[v.outbox];

export const state = (v) => ({ Host: row(v), Client: client(v) });

export const group = (v) =>
  v.mem.state === "unknown" || v.down
    ? "uncertain"
    : v.mem.state === "running"
      ? "working"
      : "rest";

export const colors = { rest: "neutral", working: "warn", uncertain: "bad" };

const labels = {
  Send: "the client sends",
  Admit: "the host admits it",
  Ack: "the client gets the ack",
  Observe: "the client sees the state",
  Prepare: "the preview is claimed",
  Dispatch: "the step goes to Revit",
  StepResult: "Revit answers, the step is saved",
  ActionSettle: "the action settles",
  SettleZeroStep: "the preview settles with no step",
  Retire: "the incomplete action is retired",
  Cancel: "someone cancels",
  Recover: "native evidence settles it",
  Crash: "the host crashes",
  Boot: "the host restarts",
  CloseRun: "the run closes",
};

export const step = (action) => labels[action.replace(/\(.*$/, "")] ?? null;
