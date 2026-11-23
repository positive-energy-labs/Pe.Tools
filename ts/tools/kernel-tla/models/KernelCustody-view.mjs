// Statechart view for KernelCustody (M1): one region for the Revit connection, one for the mutation w1.
export const title = "Revit custody and the serial bridge slot";

const live = (v) => ["P1", "P2"].find((i) => v.sess[i] === "live");

const connection = (v) => {
  const i = live(v);
  if (!i) return ["P1", "P2"].some((p) => v.alive[p]) ? "Revit running, not attached" : "No Revit";
  const who = v.custody[i] === "controlled" ? "Controlled" : "Observed";
  if (!v.alive[i]) return `${who}, process gone`;
  return v.conn[i] ? `${who}, connected` : `${who}, socket lost`;
};

const request = (v) => {
  const p = v.phase.w1;
  if (p === "dispatched") return v.uncertain.w1 ? "Write uncertain, slot held" : "Write in flight";
  if (p === "settled") return `Write ${v.outcome.w1}`;
  return p === "queued" ? "Write waiting" : "No write";
};

export const state = (v) => ({ Revit: connection(v), Write: request(v) });

export const group = (v) =>
  v.phase.w1 === "dispatched" ? "holding" : v.phase.w1 === "settled" ? "settled" : "idle";

export const colors = { idle: "neutral", holding: "warn", settled: "ok" };

const labels = {
  Start: "Revit starts",
  Register: "Revit registers",
  RefuseForeign: "a foreign checkout is refused",
  Drop: "the socket drops",
  Reconnect: "the same Revit reconnects",
  Replace: "the same Revit re-registers on a new socket",
  Die: "Revit dies",
  NoticeDeath: "the host sees the death",
  Enqueue: "a write is asked for",
  Dispatch: "the write takes the slot",
  RefuseGone: "the document is gone, refused",
  Unsettled: "Revit answers 'still running'",
  Deliver: "the answer arrives",
  ReleaseSlot: "the slot frees",
};

export const step = (action) => labels[action.replace(/\(.*$/, "")] ?? null;
