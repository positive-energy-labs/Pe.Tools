export const title = "K7 shell kernel";

const labels = {
  idle: "Ready",
  dispatched: "Act pending",
  applied: "Act applied",
  held: "Held for acknowledgment",
  discarded: "Act discarded",
  failed: "Act failed",
  unknown: "Act outcome unknown",
};

export function state({ s }) {
  const { admission, act, cut, view } = s;
  const { inc, epoch } = admission.attachment;
  const verdict = labels[act.status];
  const inventory = cut.inv.result.kind === "failure" ? "Inventory unavailable" : "Inventory ready";
  const undo = act.undo.empty ? "" : ` · undo ${act.undo.status}`;
  return {
    id: `${inc}/${epoch}/${admission.live}/${act.status}/${inventory}`,
    label: `${verdict} · ${inventory}`,
    detail: `Attachment ${inc}/${epoch} · ${admission.live ? `${admission.key[1]} / ${admission.key[2]} (${admission.custody})` : "retired"} · ${view.empty ? "no frame view" : "frame view retained"}${undo}`,
  };
}

export function group({ s }) {
  return s.act.status;
}

export default { title, state, group };
