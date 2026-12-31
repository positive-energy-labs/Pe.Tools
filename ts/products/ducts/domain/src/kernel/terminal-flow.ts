import type { Immutable } from "@pe/host-contracts/agent/immutable";
import type { DuctSnapshot } from "../types.ts";

type Node = DuctSnapshot["nodes"][number];

export const REVIT_FLOW_SLOT = "revit:Flow";

export function slotFlowOf(
  node: Immutable<Node>,
  slot: string,
): { slot: string; cfm: number | null } {
  const candidate = node.facts.find((f) => f.key === `slot:${slot}`);
  if (candidate) return { slot, cfm: candidate.value ?? null };
  const named = node.flowParameter ?? null;
  if (slot === REVIT_FLOW_SLOT && named !== slot) {
    const stated = node.connectors.flatMap((c) => (c.flowCfm == null ? [] : [c.flowCfm]));
    const sum = stated.reduce((total, cfm) => total + cfm, 0);
    return { slot, cfm: stated.length ? Number(sum.toFixed(3)) + 0 : null };
  }
  if (named != null && named !== slot) return { slot, cfm: null };
  return { slot, cfm: node.facts.find((f) => f.key === "flow")?.value ?? null };
}

export function slotCoverage(
  nodes: readonly Node[],
  named: readonly (string | null | undefined)[],
): { slot: string; covered: number; total: number }[] {
  const terminals = nodes.filter((n) => n.kind === "terminal");
  const slots = [
    ...new Set(
      [...named, ...terminals.map((t) => t.flowParameter), REVIT_FLOW_SLOT].filter(
        (s): s is string => !!s,
      ),
    ),
  ];
  return slots
    .map((slot) => ({
      slot,
      covered: terminals.filter((t) => (slotFlowOf(t, slot).cfm ?? 0) > 0).length,
      total: terminals.length,
    }))
    .sort((a, b) => b.covered - a.covered);
}
