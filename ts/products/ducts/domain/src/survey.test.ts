import { describe, expect, it } from "vite-plus/test";

import { bin } from "./bins.ts";
import { toCapture } from "./capture.ts";

import { survey } from "./survey.ts";
import { resolveInputs } from "./calc/inputs.ts";
import { FIRM_SEED, workLayer } from "./input-layers.ts";
import { elementSubject } from "./work-subject.ts";
import type { DuctsDesign } from "@pe/ducts-contract/system-work";
import { designOf } from "./test-design.ts";
import {
  connOf,
  ductOf,
  factOf,
  groupOf,
  nodeOf,
  round,
  snapshotOf,
  storeOf,
  systemOf,
  uniqueIdOf,
  type Connector,
  type Node,
} from "./snapshot.fixture.ts";
import type { DuctSnapshot } from "./types.ts";

const port = (
  index: number,
  to: { elementId: number; connector: number } | null,
  areaFt2: number | null = 0.7854,
) =>
  connOf(index, to && [to.elementId, to.connector], {
    ...round(12),
    point: [0, 0, 9],
    classification: "SupplyAir",
    areaFt2,
  });
const node = (
  id: number,
  kind: Node["kind"],
  groupId: string | null,
  connectors: Connector[],
  facts: Node["facts"] = [],
) =>
  nodeOf(id, kind, {
    family: kind,
    type: "Standard",
    levelId: 100,
    point: [0, 0, 9],
    groupId,
    systemName: "SA",
    classification: "Supply Air",
    connectors,
    facts,
  });
const duct = (id: number, groupId: string, connectors: Connector[]) =>
  ductOf(id, {
    type: "Round Duct",
    ...round(12),
    lengthFt: 10,
    polyline: [
      [0, 0, 9],
      [10, 0, 9],
    ],
    levelId: 100,
    groupId,
    systemName: "SA",
    classification: "Supply Air",
    connectors,
  });
const mark = (text: string) => factOf("mark", text);
const flow = (value: number) => factOf("flow", value, { unit: "cfm" });

const snapshot = (area31: number | null): DuctSnapshot =>
  snapshotOf({
    groups: [
      groupOf("g10", { rootIds: [1], terminalCount: 2, elementCount: 4 }),
      groupOf("g12", { rootIds: [2], elementCount: 1 }),
      groupOf("g40", { terminalCount: 2, elementCount: 3 }),
    ],
    nodes: [
      node(1, "equipment", null, [port(1, { elementId: 10, connector: 1 })], [mark("FC-4")]),
      node(2, "equipment", null, [port(1, { elementId: 12, connector: 1 })], [mark("FC-7")]),
      node(3, "equipment", null, [], [mark("FC-99")]),
      node(30, "terminal", "g10", [port(1, { elementId: 10, connector: 2 }, 0.7854)]),
      node(31, "terminal", "g10", [port(1, { elementId: 11, connector: 2 }, area31)]),
      node(40, "terminal", "g40", [port(1, { elementId: 13, connector: 1 })], [flow(120)]),
      node(41, "terminal", "g40", [port(1, { elementId: 13, connector: 2 })]),
    ],
    segments: [
      duct(10, "g10", [
        port(1, { elementId: 1, connector: 1 }),
        port(2, { elementId: 30, connector: 1 }),
        port(3, { elementId: 11, connector: 1 }),
      ]),
      duct(11, "g10", [
        port(1, { elementId: 10, connector: 3 }),
        port(2, { elementId: 31, connector: 1 }),
      ]),
      duct(12, "g12", [port(1, { elementId: 2, connector: 1 }), port(2, null)]),
      duct(13, "g40", [
        port(1, { elementId: 40, connector: 1 }),
        port(2, { elementId: 41, connector: 1 }),
      ]),
    ],
  });

const typed = (id: number, value: number) => ({
  flows: { [elementSubject({ uniqueId: uniqueIdOf(id) })]: { edit: { by: "human", value } } },
});
const flowsIn = (work: DuctsDesign, s = snapshot(0.7854)) => {
  const { flows, findings } = survey(toCapture(s), work);
  const calc = resolveInputs({ snapshot: s, work: workLayer(work), firm: FIRM_SEED }).terminals;
  for (const [id, flow] of flows) expect(flow.cfm).toBe(calc[id]!.cfm.value);
  return { flows, silent: findings.filter(({ kind }) => kind === "no-flow") };
};

describe("one flow for a terminal", () => {
  it("is the Revit value, and a terminal with none is a finding", () => {
    const { flows, silent } = flowsIn(designOf());
    expect(flows.get(40)).toEqual({ cfm: 120, source: "revit" });
    expect(flows.get(41)).toEqual({ cfm: null, source: null, finding: "no-flow" });
    expect(silent.map(({ elementIds }) => elementIds)).toEqual([[30], [31], [41]]);
  });

  it("is the typed value over Revit", () => {
    expect(flowsIn(designOf(typed(40, 90))).flows.get(40)).toEqual({ cfm: 90, source: "override" });
  });

  it("stays 0 where Pe wrote 0, in the survey as in the calculation", () => {
    const s = snapshot(0.7854);
    s.nodes.find(({ id }) => id === 40)!.facts = [flow(0)];
    s.store = storeOf({
      terminalFlows: {
        [uniqueIdOf(40)]: { cfm: 0, source: "", appliedAt: "", parameter: s.slots.terminalFlow },
      },
    });
    const { flows, silent } = flowsIn(designOf(), s);
    expect(flows.get(40)).toEqual({ cfm: 0, source: "revit" });
    expect(silent.map(({ elementIds }) => elementIds)).toEqual([[30], [31], [41]]);
  });
});

describe("a group with no air mover", () => {
  it("raises one blocking no-fan finding; an edit passive root is no fan", () => {
    const s = snapshot(0.7854);
    s.groups[0]!.systemNames = ["SA 1"];
    s.groups[1]!.systemNames = ["SA 2"];
    s.systems = [
      systemOf(1, { name: "SA 1", baseEquipmentId: 1 }),
      systemOf(2, { name: "SA 2", baseEquipmentId: 2 }),
    ];
    const work = designOf({});
    const found = survey(toCapture(s), work).findings.filter((f) => f.kind === "no-fan");
    expect(found.map((f) => f.groupId)).toEqual(["g40"]);
    expect(found[0]!.elementIds).toEqual([40, 41]);
    expect(bin(found[0]!)).toBe("blocking");
    const passive = designOf({
      roles: {
        "UniqueId:6d52156a-3876-4d76-b641-341454252f26-00000001": {
          edit: { by: "human", value: { role: "passive" } },
        },
      },
    });
    const again = survey(toCapture(s), passive).findings.filter((f) => f.kind === "no-fan");
    expect(again.map((f) => f.groupId)).toEqual(["g10", "g40"]);
  });
});
