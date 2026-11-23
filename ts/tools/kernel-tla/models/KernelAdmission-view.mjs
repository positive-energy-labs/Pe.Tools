export const title =
  "KernelAdmission (M2) — one monotonic Admission basis; lagging Draw published only from the admitted projection; roster completions carry their epoch";
export function state(v) {
  const url = v.hist?.[(v.cursor ?? 1) - 1] ?? {};
  return {
    id: `e${v.epoch}:${v.admTarget}/${v.roster}/${v.activity}`,
    label: `epoch ${v.epoch} · adm ${v.admTarget} (${v.admSubject}) · roster ${v.roster} · ${v.activity}`,
    detail: `docs {${[...(v.docs ?? [])].join(",")}} pin=${url.pin} plan=${url.plan} focus=${url.focus} cursor=${v.cursor}/${v.hist?.length ?? 0} wanted=${v.wantedKind} · drawn ${v.drawnPlan}/${v.drawnFocus}@e${v.drawnEpoch} · rosterInFlight {${[...(v.rosterInFlight ?? [])].join(",")}} accepted@e${v.rosterEpoch}`,
  };
}
export function step(action, from, to) {
  return { label: action, detail: `${state(from).label} → ${state(to).label}` };
}
export default { title, state, step };
