import { elementSubject } from "./work-subject.ts";
import type {
  DuctTerminalFlowSource,
  DuctEquipmentFlowSource,
} from "@pe/ducts-contract/duct-systems/ducts-read";
import type { DuctFlow } from "@pe/ducts-contract/duct-inputs";

import { slotFlowOf } from "./kernel/terminal-flow.ts";
import type { DuctSnapshot } from "./types.ts";

type Node = DuctSnapshot["nodes"][number];

export type FlowSource = DuctTerminalFlowSource;
export interface TerminalFlow {
  cfm: number | null;
  source: FlowSource | null;
  finding?: "no-flow";
}
export interface FlowFinding {
  kind: "no-flow";
  terminal: number;
}

export const markOf = (node: Node | null | undefined) =>
  node?.facts.find((f) => f.key === "mark")?.text ?? null;

export type RoomFlows = ReadonlyMap<number, { cfm: number; source: string }>;

export function terminalFlows(
  snapshot: DuctSnapshot,
  flowsStaged: Record<string, DuctFlow>,
  roomFlows?: RoomFlows,
): { flows: Map<number, TerminalFlow>; findings: FlowFinding[] } {
  const findings: FlowFinding[] = [];
  const flows = new Map<number, TerminalFlow>();
  for (const node of snapshot.nodes.filter((n) => n.kind === "terminal")) {
    const override = flowsStaged[elementSubject(node)];
    const revit = slotFlowOf(node, snapshot.slots.terminalFlow).cfm;
    const room = roomFlows?.get(node.id);
    const flow: TerminalFlow =
      override != null
        ? { cfm: override, source: "override" }
        : room
          ? { cfm: room.cfm, source: `rooms:${room.source}` }
          : revit != null && revit > 0
            ? { cfm: revit, source: "revit" }
            : { cfm: null, source: null, finding: "no-flow" };
    if (flow.finding) findings.push({ kind: "no-flow", terminal: node.id });
    flows.set(node.id, flow);
  }
  return { flows, findings };
}

export type EquipmentFlowSource = DuctEquipmentFlowSource;
export interface EquipmentFlow {
  cfm: number | null;
  source: EquipmentFlowSource | null;
  grilles?: number;
}

export function equipmentFlows(
  snapshot: DuctSnapshot,
  edit: Record<string, DuctFlow>,
): Map<number, EquipmentFlow> {
  return new Map(
    snapshot.nodes
      .filter((n) => n.kind === "equipment")
      .map((node) => {
        const override = edit[elementSubject(node)];
        const revit = node.facts.find((f) => f.key === "fanFlow")?.value ?? null;
        const flow: EquipmentFlow =
          override != null
            ? { cfm: override, source: "override" }
            : revit != null && revit > 0
              ? { cfm: revit, source: "revit" }
              : { cfm: null, source: null };
        return [node.id, flow];
      }),
  );
}
