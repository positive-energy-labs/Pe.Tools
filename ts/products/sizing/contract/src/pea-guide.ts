const skill = `---
name: size-equipment
description: Use to size or choose heating and cooling equipment (Manual S) against a load report - match report systems to units, enter cut sheet capacity, compare it with the loads and stage the choice for review.
finds: size equipment, pick equipment, choose a unit, tonnage, capacity, equipment selection, match units to loads, big enough, is this unit big enough, undersized, oversized, cut sheet
---

# Size equipment against the load report

1. Read the comparison: pe_read key route:reads.value, input { read: "sizing.units", args: { target: <document key> } }. It gives each placed unit, each report system, their loads, a state, an ordered list of findings and the Work revision (work.revision). The first finding with a status gives the state, one with blocks true stops recording, and refusal repeats the first of those. Read route:sizing for the same model once: it gives peaMay and, in graph.verbs, the key and input of each recording command. People say a system's number: find it in systems by label.
2. If no unit is matched to the system, stage the match on the unit it belongs to: pe_do key route:sizing.edit, expectedRevision <work.revision>, input { edits }, where the edit has target { at: "cell", product: "sizing", cell: "match", subject: <unit subject> } and value { role: "indoor", systems: [{ id, label }] }. Use proposed when it is there; otherwise ask which unit, and never guess. An outdoor unit takes role "outdoor" and all of its systems.
3. If you were given a cut sheet, read it. Stage model, sensible, latent, heating (Btu/h at the stated conditions, or "none" for what the unit does not do), outdoorDb, enteringDb, enteringWb, airflow, heatingOutdoorDb, sourcePath and sourcePage as cells of that unit, in the same call as the match. Use the report's design conditions to pick the row of the table, and do not interpolate without saying so.
4. Read sizing.units again. Report the percentage for sensible, latent, heating and total cooling, any shortfall, and the text of every finding, then stop.

Without a cut sheet, stage the match only, state the three loads and say: "I need the cut sheet to compare equipment." Never give a capacity from memory, from nominal tons or from the model number.

Record with the sizing.match and then the sizing.select verb only when the person asked you to record, or when peaMay is "apply". Blank limits mean the firm has set none: give the percentages and never say a unit passes. Loads marked "not ACCA approved" are calculated, not the engineer's report: say so. A unit must already be placed in Revit. Sizing does not write to Revit yet.
`;

export const peaGuide = {
  instructions:
    "To size or choose HVAC equipment, or for Manual S, use /sizing and skill:@product/skills/size-equipment. Never state an equipment capacity without its cut sheet.",
  skills: [{ name: "size-equipment", content: skill }],
};
