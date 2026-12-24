import type { Immutable } from "@pe/host-contracts/agent/route-types";
import type { DuctSnapshot } from "../types.ts";
import { DUCT_UNIT_KINDS, FAN_BLOCKER_KINDS } from "@pe/ducts-contract/vocabulary.neutral";

export const VOCABULARY: DuctSnapshot["vocabulary"] = {
  unitKinds: [...DUCT_UNIT_KINDS],
  blockerKinds: [...FAN_BLOCKER_KINDS],
};

export const CALC_GROUP = "calc";

export const EMPTY_SNAPSHOT: DuctSnapshot = {
  document: { title: "", readAt: "", elapsedMs: 0, networkBasedCalculations: false },
  coordinateEncoding: "native-double",
  vocabulary: VOCABULARY,
  levels: [],
  groups: [],
  nodes: [],
  segments: [],
  flows: [],
  issues: [],
  layers: [],
  systems: [],
  slots: {
    requiredEsp: "",
    fanFlow: "",
    componentDrop: "",
    terminalDrop: "",
    fittingCoefficient: "",
    terminalFlow: "",
    label: "",
  },
};

export function calcSnapshot(raw: DuctSnapshot): DuctSnapshot {
  return {
    ...raw,
    groups: [
      {
        id: CALC_GROUP,
        rootIds: [],
        classifications: [],
        systemNames: [],
        terminalCount: raw.nodes.filter((n) => n.kind === "terminal").length,
        elementCount: raw.nodes.length + raw.segments.length,
        loops: 0,
        issueIds: [],
      },
    ],
    nodes: raw.nodes.map((node) => ({ ...node, groupId: CALC_GROUP })),
    segments: raw.segments.map((segment) => ({ ...segment, groupId: CALC_GROUP })),
  };
}

export function calcSystems(snapshot: Immutable<Pick<DuctSnapshot, "systems">>): string[] {
  return snapshot.systems.map((system) => system.name);
}
