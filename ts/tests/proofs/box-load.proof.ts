import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { withRevit } from "./src/with-revit.ts";

const WORK_MS = 120_000;
const PE_APPS = `Result(System.AppDomain.CurrentDomain.GetAssemblies().Count(a => a.GetName().Name == "Pe.App"));`;
const WALK = `using Autodesk.Revit.DB;
var all = new FilteredElementCollector(doc).WhereElementIsNotElementType().ToElements();
Result(new { count = all.Count, named = all.Count(e => (e.Name ?? "").Length > 0 && e.get_BoundingBox(null) != null) });`;

test(
  "one ordinary load: two minutes of model walks all count the same, on the code built here",
  withRevit({ year: 2026, model: "snowdon-26" }, async ({ script, revit, evidence, signal }) => {
    const { shell, generation } = revit.match.built;
    const ours = [1, shell.identity, generation.identity];
    const running = async () => {
      const code = (await revit.client.getGenerationStatus(signal)).loaded?.code;
      return [await script<number>(PE_APPS), code?.shell.identity, code?.generation.identity];
    };
    expect(await running()).toEqual(ours);
    const [seconds, seen, ends] = [[] as number[], new Set<string>(), Date.now() + WORK_MS];
    while (Date.now() < ends) {
      const began = performance.now();
      seen.add(JSON.stringify(await script(WALK)));
      seconds.push((performance.now() - began) / 1000);
    }
    expect([...seen]).toEqual([expect.stringMatching(/^{"count":[1-9]\d*,"named":[1-9]\d*}$/)]);
    expect(await running()).toEqual(ours);
    const sorted = seconds.toSorted((a, b) => a - b);
    const [median, slowest] = [sorted[sorted.length >> 1]!, sorted.at(-1)!];
    const load = { walks: sorted.length, median, slowest, counted: [...seen][0], seconds };
    writeFileSync(join(evidence, "load.json"), JSON.stringify(load));
    console.log(
      `LOAD ${sorted.length} walks, median ${median.toFixed(2)} s, slowest ${slowest.toFixed(2)} s`,
    );
  }),
);
