export const title =
  "KernelComposition (M7) — zero-state seam composer over shared KernelBasis tuples; Notices are a pure derived operator; basis change races the lagging NoticeRetire hold";
const basis = (b) => (b ? `(inc${b.inc},e${b.epoch},r${b.rev})` : "?");
export function state(v) {
  return {
    id: `inc${v.incarnation}/a${v.admBasis?.epoch}/${v.cmdState}`,
    label: `inc ${v.incarnation} ${v.custody} · adm ${basis(v.admBasis)}${v.admLive ? "" : " (retired)"} ${v.admLifetime} · cmd ${v.cmdState}`,
    detail: `ev ${basis(v.evBasis)} ${v.evLifetime} ${v.evState} · intent ${basis(v.intentBasis)} ${v.intentState} · cmdBasis ${basis(v.cmdBasis)} cmdEv ${basis(v.cmdEvBasis)} ack=${v.heldAcked} · view ${v.viewState} ${basis(v.viewBasis)} · writes ${v.nativeWrites} reads ${v.reads} · snap ${v.snapValid ? `${basis(v.snapBasis)} ${v.snapLifetime}` : "invalid"}`,
  };
}
export function step(action, from, to) {
  return { label: action, detail: `${state(from).label} → ${state(to).label}` };
}
export default { title, state, step };
