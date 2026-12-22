import type { SystemScope } from "./system-scope.ts";
import type { DuctSnapshot } from "./types.ts";

export const slotWord = (slot: string | null | undefined) => slot ?? "no parameter";

export interface AirflowOption {
  slot: string;
  label: string;
  have: number;
  of: number;
}

export type AirflowOf = "terminal" | "unit";

const NOUN: Record<AirflowOf, string> = { terminal: "terminal", unit: "unit" };

export function airflowOptions(
  snapshot: Pick<DuctSnapshot, "slots" | "airflowCandidates" | "fanFlowCandidates" | "nodes">,
  scope: Pick<SystemScope, "groups" | "terminals" | "units"> | null,
  of: AirflowOf = "terminal",
): { current: string; options: AirflowOption[] } {
  const current = of === "unit" ? snapshot.slots.fanFlow : snapshot.slots.terminalFlow;
  const kind = of === "unit" ? "equipment" : "terminal";
  const members =
    (scope ? (of === "unit" ? scope.units : scope.terminals) : null) ??
    new Set(snapshot.nodes.filter((n) => n.kind === kind).map((n) => n.id));
  const inScope = members.size;
  const groups = new Set(scope?.groups ?? []);
  const key = of === "unit" ? "fanFlow" : "flow";
  const read = snapshot.nodes.filter(
    (n) =>
      members.has(n.id) &&
      (n.flowParameter ?? current) === current &&
      (n.facts.find((f) => f.key === key)?.value ?? 0) > 0,
  ).length;
  const candidates =
    (of === "unit" ? snapshot.fanFlowCandidates : snapshot.airflowCandidates) ?? [];
  const options = candidates.map((c) => {
    const have = !scope
      ? c.have
      : c.slot === current
        ? read
        : Math.min(
            inScope,
            c.groups.filter((g) => groups.has(g.groupId)).reduce((a, g) => a + g.have, 0),
          );
    const where = ` · ${c.where}${c.shared ? ", shared" : ""}`;
    return { slot: c.slot, label: `${slotWord(c.slot)}${where}`, have, of: scope ? inScope : c.of };
  });
  if (!options.some((o) => o.slot === current))
    options.push({
      slot: current,
      label: `${slotWord(current)} · ${read ? "read now" : `on no ${NOUN[of]}`}`,
      have: read,
      of: inScope,
    });
  const best = new Map<string, AirflowOption>();
  for (const o of options) if ((best.get(o.slot)?.have ?? -1) < o.have) best.set(o.slot, o);
  return {
    current,
    options: [...best.values()].sort((a, b) => b.have - a.have || a.label.localeCompare(b.label)),
  };
}
