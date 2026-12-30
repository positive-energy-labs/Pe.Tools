import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, test } from "vite-plus/test";
import { listModels } from "./src/models.ts";
import { checkout } from "./src/prepare.ts";
import { withRevit } from "./src/with-revit.ts";

const want = { year: 2026, model: "snowdon-26" };

const LINK = `List<RevitLinkInstance> placed() => new FilteredElementCollector(doc).OfClass(typeof(RevitLinkInstance)).Cast<RevitLinkInstance>().ToList();
var types = new FilteredElementCollector(doc).OfClass(typeof(RevitLinkType)).Cast<RevitLinkType>().Where(t => !t.IsNestedLink).ToList();
var kept = types.Where(t => Arg<string[]>("keep").Any(t.Name.Contains)).ToList();
Transact("Proof: leave out the other links", () => doc.Delete(types.Except(kept).Select(t => t.Id).ToList()));
var before = placed().ToDictionary(i => i.Id, i => i.GetTotalTransform());
foreach (var type in kept) {
    using var worksets = new WorksetConfiguration();
    type.LoadFrom(ModelPathUtils.ConvertUserVisiblePathToModelPath(Path.Combine(Arg<string>("folder"), type.Name)), worksets);
}
Result(placed().Where(i => before.ContainsKey(i.Id)).Select(i => {
    var (was, now) = (before[i.Id], i.GetTotalTransform());
    return new { document = i.GetLinkDocument()?.PathName, off = now.Origin.DistanceTo(was.Origin) + now.BasisX.DistanceTo(was.BasisX) + now.BasisY.DistanceTo(was.BasisY) };
}).ToArray());`;

const ROOM = `var link = new FilteredElementCollector(doc).OfClass(typeof(RevitLinkInstance)).Cast<RevitLinkInstance>().First(i => i.Name.Contains("Architectural"));
var place = link.GetTotalTransform();
var plans = new FilteredElementCollector(doc).OfClass(typeof(ViewPlan)).Cast<ViewPlan>().Where(v => !v.IsTemplate && v.ViewType == ViewType.FloorPlan && v.GenLevel is not null).ToList();
Result((from room in new FilteredElementCollector(link.GetLinkDocument()).OfClass(typeof(SpatialElement)).OfType<Room>().Where(r => r.Area > 100).OrderByDescending(r => r.Area)
    let z = place.OfPoint(((LocationPoint)room.Location).Point).Z
    let plan = plans.FirstOrDefault(v => Math.Abs(v.GenLevel.ProjectElevation - z) < 0.1)
    let loops = room.GetBoundarySegments(new SpatialElementBoundaryOptions())
    where plan is not null && loops.Count == 1 && loops[0].All(s => s.GetCurve() is Line { Length: > 0.1 })
    select new { view = plan.UniqueId, sqft = room.Area, outline = loops[0].Select(s => place.OfPoint(s.GetCurve().GetEndPoint(0))).Select(p => new[] { p.X, p.Y }).ToArray() }).First());`;

const MEMORY = `var p = System.Diagnostics.Process.GetCurrentProcess();
Result(new { now = p.WorkingSet64 >> 20, peak = p.PeakWorkingSet64 >> 20 });`;

test(
  "the envelope of a room drawn from the linked architect reads the same twice",
  withRevit(want, async ({ host, script, doc, evidence }) => {
    const memoryBeforeMb = await script(MEMORY);
    const { path } = listModels().find(({ alias }) => alias === want.model)!;
    const placed = await script<{ document: string | null; off: number }[]>(LINK, {
      input: { folder: dirname(path), keep: ["Architectural", "Structural"] },
    });
    expect(placed.length).toBeGreaterThanOrEqual(2);
    for (const { document, off } of placed) {
      expect(document).toMatch(/Architectural|Structural/);
      expect(off).toBeLessThan(1e-6);
    }
    const room = await script<{ view: string; sqft: number; outline: number[][] }>(ROOM);
    await script(readFileSync(join(checkout, "tools/load-geometry/draw-rooms.cs"), "utf8"), {
      input: { copy: doc.path, rooms: { [room.view]: { "Drawn by the proof": room.outline } } },
    });
    const memoryAfterOpenMb = await script(MEMORY);
    const seconds: number[] = [];
    const read = async () => {
      const started = performance.now();
      const answer = await host.run("rooms.envelope", { views: [room.view] });
      seconds.push(Math.round((performance.now() - started) / 100) / 10);
      return answer;
    };
    const first = await read();
    const answer = await read();
    writeFileSync(
      join(evidence, "linked.envelope.json"),
      JSON.stringify({
        ...{ seconds, memoryBeforeMb, memoryAfterOpenMb, memoryAfterMb: await script(MEMORY) },
        ...{ opened: { placed }, answer },
      }),
    );
    const lasting = ({ envelope }: typeof answer) => ({
      ...envelope,
      coverage: { ...envelope.coverage, ms: 0 },
    });
    expect(lasting(answer)).toEqual(lasting(first));
    const { views, regions, frames } = answer.envelope;
    expect(views).toMatchObject([{ view: room.view, regionSource: "drawn-regions" }]);
    const drawn = regions.find(({ name }) => name === "Drawn by the proof");
    expect(Math.abs(drawn!.sqft / room.sqft - 1)).toBeLessThan(0.02);
    expect(drawn!.faces.some(({ walls }) => walls.length > 0)).toBe(true);
    expect(frames.some((frame) => frame.linkInstanceId && frame.wallFeet > 0)).toBe(true);
  }),
);
