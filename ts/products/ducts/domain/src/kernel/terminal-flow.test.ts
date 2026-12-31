import { describe, expect, it } from "vite-plus/test";

import { factOf, nodeOf } from "../snapshot.fixture.ts";
import { slotFlowOf } from "./terminal-flow.ts";

const terminal = (flow: number | null, flowParameter: string | null) =>
  nodeOf(40, "terminal", {
    category: "Air Terminals",
    point: [0, 0, 9],
    flowParameter,
    facts:
      flow == null ? [] : [factOf("flow", flow, { unit: "cfm", provenance: "designer-stated" })],
  });

describe("slotFlowOf", () => {
  it("uses the same Revit parameter on the roster and walk without connector flow", () => {
    const roster = terminal(null, null);
    roster.facts.push(
      factOf("slot:revit:Flow", 123, { unit: "cfm", provenance: "designer-stated" }),
    );
    expect(slotFlowOf(roster, "revit:Flow").cfm).toBe(123);
    expect(slotFlowOf(terminal(123, "revit:Flow"), "revit:Flow").cfm).toBe(123);
    expect(slotFlowOf(roster, "Other").cfm).toBeNull();
  });
  it("reads the flow fact only when the snapshot's flow parameter is the confirmed slot", () => {
    expect(slotFlowOf(terminal(120, "PE_Airflow"), "PE_Airflow")).toEqual({
      slot: "PE_Airflow",
      cfm: 120,
    });
    expect(slotFlowOf(terminal(120, "Flow"), "PE_Airflow")).toEqual({
      slot: "PE_Airflow",
      cfm: null,
    });
    expect(slotFlowOf(terminal(120, null), "PE_Airflow")).toEqual({ slot: "PE_Airflow", cfm: 120 });
    expect(slotFlowOf(terminal(null, "PE_Airflow"), "PE_Airflow")).toEqual({
      slot: "PE_Airflow",
      cfm: null,
    });
  });
});
