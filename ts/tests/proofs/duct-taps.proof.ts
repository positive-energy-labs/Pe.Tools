import { bundledPeaSkills } from "@pe/product-catalog/skills";
import { expect, test } from "vite-plus/test";
import { withRevit } from "./src/with-revit.ts";

const membership = `
bool Terminal(Element e) => e.Category?.Id.Value == (long)BuiltInCategory.OST_DuctTerminal;
var taps = new FilteredElementCollector(doc).OfClass(typeof(Duct)).Cast<Duct>()
    .Where(d => d.MEPSystem is MechanicalSystem)
    .SelectMany(d => d.ConnectorManager.Connectors.Cast<Connector>()
        .Where(c => c.ConnectorType == ConnectorType.Curve)
        .SelectMany(c => c.AllRefs.Cast<Connector>()
            .Where(r => r.ConnectorType == ConnectorType.End && Terminal(r.Owner))
            .Select(r => new { ductId = d.Id.Value, terminal = r.Owner.Id.Value, system = d.MEPSystem.Id.Value })))
    .ToList();
var systems = taps.GroupBy(t => t.system).Select(group => {
    var system = (MechanicalSystem)doc.GetElement(new ElementId(group.Key));
    return new {
        system = group.Key, system.IsWellConnected, ductId = group.First().ductId,
        side = group.Select(t => t.terminal).Distinct().ToArray(),
        expected = system.Elements.Cast<Element>().Where(Terminal).Select(e => e.Id.Value).OrderBy(id => id).ToArray()
    };
});
Result(systems.OrderByDescending(s => s.IsWellConnected).ThenByDescending(s => s.side.Length).FirstOrDefault());`;

test(
  "the script guide reaches side-mounted terminals on the same duct system",
  withRevit({ year: 2026, model: "snowdon-26" }, async ({ script }) => {
    const guide = bundledPeaSkills.find((s) => s.name === "write-revit-csharp-script")!.content;
    const source = guide.split("## Trace duct terminals")[1]!.split("```cs\n")[1]!.split("```")[0]!;
    const example = await script<{
      system: number;
      ductId: number;
      side: number[];
      expected: number[];
    }>(membership);
    console.log("Revit membership", JSON.stringify(example));
    expect(example).toBeTruthy();
    const { ductId, side, expected } = example;
    const input = { ductId };
    const ends = source.replace(
      "port.System.Id == system",
      'port.System.Id == system && port.Kind == "end"',
    );
    const before = await script<number[]>(ends, { input });
    const after = await script<number[]>(source, { input });
    console.log("End only", JSON.stringify(before), "All physical ports", JSON.stringify(after));
    expect(side.length).toBeGreaterThan(0);
    expect(side.some((id) => !before.includes(id))).toBe(true);
    expect(after.sort((a, b) => a - b)).toEqual(expected);
    expect(after).toEqual(expect.arrayContaining(side));
  }),
);
