import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pagePublicationResultSchema } from "@pe/host-contracts/pe-api";
import { expect, test } from "vite-plus/test";
import type { Input, Output } from "./src/host.ts";
import { listModels } from "./src/models.ts";
import { checkout } from "./src/prepare.ts";
import { withRevit, type Proof } from "./src/with-revit.ts";

const want = { year: 2026, model: "snowdon-26" };
type Question = Input<"space.query">["question"];
type Sweep = Extract<Output<"space.query">, { kind: "sweep" }>;
type Point = [number, number, number];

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

const DUCT = `var duct = new FilteredElementCollector(doc).OfClass(typeof(Duct)).Cast<Duct>()
    .Where(d => d.Location is LocationCurve { Curve: Line l } && Math.Abs(l.Direction.Z) < 0.01).OrderByDescending(d => ((LocationCurve)d.Location).Curve.Length).First();
var line = ((LocationCurve)duct.Location).Curve;
double[] at(double share) { var p = line.Evaluate(share, true); return [p.X, p.Y, p.Z]; }
double size(BuiltInParameter p) => duct.get_Parameter(p)?.AsDouble() ?? 0;
var round = size(BuiltInParameter.RBS_CURVE_DIAMETER_PARAM);
Result(new { uniqueId = duct.UniqueId, from = at(0.25), middle = at(0.5), to = at(0.75),
    widthFt = round > 0 ? round : size(BuiltInParameter.RBS_CURVE_WIDTH_PARAM), heightFt = round > 0 ? round : size(BuiltInParameter.RBS_CURVE_HEIGHT_PARAM) });`;

const REAL = `Result(Input["handles"]!.Select(h => {
    var link = (string?)h["linkInstanceUniqueId"];
    var source = link is null ? doc : ((RevitLinkInstance)doc.GetElement(link)).GetLinkDocument();
    var element = source.GetElement((string)h["uniqueId"]!);
    return new { elementId = element?.Id.Value, category = element?.Category?.Name };
}).ToArray());`;

const BOX = `var (at, half) = (Arg<double[]>("at"), Arg<double>("halfFt"));
XYZ corner(int x, int y) => new(at[0] + x * half, at[1] + y * half, at[2] - half);
XYZ[] round = [corner(-1, -1), corner(1, -1), corner(1, 1), corner(-1, 1)];
var loop = CurveLoop.Create(round.Select((p, i) => (Curve)Line.CreateBound(p, round[(i + 1) % 4])).ToList());
Transact("Proof: a box across the run", () => {
    var shape = DirectShape.CreateElement(doc, new ElementId(BuiltInCategory.OST_GenericModel));
    shape.SetShape([GeometryCreationUtilities.CreateExtrusionGeometry([loop], XYZ.BasisZ, 2 * half)]);
    Result(shape.UniqueId);
});`;

const DELETE = `Transact("Proof: take the box away", () => doc.Delete(doc.GetElement(Arg<string>("uniqueId")).Id));
Result(doc.GetElement(Arg<string>("uniqueId")) is null);`;

const structure = (
  change: string,
) => `var type = new FilteredElementCollector(doc).OfClass(typeof(RevitLinkType)).Cast<RevitLinkType>().First(t => t.Name.Contains("Structural"));
${change};
Result(type.GetLinkedFileStatus().ToString());`;

const MEMORY = `var p = System.Diagnostics.Process.GetCurrentProcess();
Result(new { now = p.WorkingSet64 >> 20, peak = p.PeakWorkingSet64 >> 20 });`;

async function linkSiblings({ script }: Proof) {
  const { path } = listModels().find(({ alias }) => alias === want.model)!;
  const links = await script<{ document: string | null; off: number }[]>(LINK, {
    input: { folder: dirname(path), keep: ["Architectural", "Structural"] },
  });
  expect(links.length).toBeGreaterThanOrEqual(2);
  for (const { document, off } of links) {
    expect(document).toMatch(/Architectural|Structural/);
    expect(off).toBeLessThan(1e-6);
  }
  return links;
}

test(
  "the envelope of a room drawn from the linked architect reads the same twice",
  withRevit(want, async (proof) => {
    const { host, script, doc, evidence } = proof;
    const memoryBeforeMb = await script(MEMORY);
    const placed = await linkSiblings(proof);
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

test(
  "space answers now, after a change, without a link and with the model closed",
  withRevit({ ...want, host: { web: true } }, async (proof) => {
    const { host, script, doc, revit, evidence, signal } = proof;
    await linkSiblings(proof);
    const duct = await script<
      Record<"from" | "middle" | "to", Point> &
        Record<"widthFt" | "heightFt", number> & { uniqueId: string }
    >(DUCT);
    const { from, middle, to, widthFt, heightFt } = duct;
    const reach = (side: 1 | -1) =>
      from.map((v, i) => (side > 0 ? Math.max(v, to[i]!) : Math.min(v, to[i]!)) + side * 4);
    const region = { kind: "box", box: [...reach(-1), ...reach(1)] };
    const itself = {
      documentKey: doc.key,
      placement: { hostDocumentKey: doc.key, linkUniqueId: null },
      subjectUniqueId: duct.uniqueId,
    };
    const run = { region, polyline: [from, to], widthFt, heightFt, clearanceFt: 0 };
    const ask = <K extends Question["kind"]>(question: Question & { kind: K }) =>
      host.run("space.query", { documentKey: doc.key, question }) as Promise<
        Extract<Output<"space.query">, { kind: K }>
      >;
    const fit = () => ask({ kind: "sweep", sweep: { ...run, filter: { exclusions: [itself] } } });
    const blockers = ({ answer }: Sweep) => answer!.obstructions.map(({ handle }) => handle);
    const named = (got: Sweep) => [...new Set(blockers(got).map((h) => h.uniqueId))].toSorted();
    const real = (handles: object[]) =>
      script<{ elementId: number; category: string }[]>(REAL, { input: { handles } });
    const now = { status: "answered", asOf: "now" };

    const first = await fit();
    expect(first).toMatchObject(now);
    const whole = await ask({ kind: "sweep", sweep: run });
    expect(whole).toMatchObject({ ...now, answer: { verdict: "full-blocked" } });
    expect(named(whole)).toContain(duct.uniqueId);
    expect(named(first)).not.toContain(duct.uniqueId);
    expect(await real(blockers(whole))).toEqual(
      blockers(whole).map(({ elementId, category }) => ({ elementId, category })),
    );
    expect((await fit()).provenance!.observationIds).toEqual(first.provenance!.observationIds);

    const halfFt = Math.max(widthFt, heightFt) / 2 + 0.5;
    const uniqueId = await script<string>(BOX, { input: { at: middle, halfFt } });
    const moved = await fit();
    expect(moved).toMatchObject({ ...now, answer: { verdict: "full-blocked" } });
    expect(moved.provenance!.basis.revision).toBeGreaterThan(first.provenance!.basis.revision);
    expect(named(moved)).toContain(uniqueId);

    const [z0, z1] = [middle[2] - 0.25, middle[2] + 0.25];
    const cut = await ask({ kind: "slice", slice: { region, z0, z1, maxPieces: 4000 } });
    const pieces = cut.answer!.elements.flatMap((element) => element.pieces);
    expect(pieces.length).toBeGreaterThan(0);
    const [x, y, , right, top] = region.box as [number, number, number, number, number];
    const shapes = pieces.map((piece) => `<polygon points="${piece.join(" ")}"/>`).join("");
    const published = await host.fetch("/pe/pages/publish", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ...{ kind: "page", slug: "space-plan", title: "What is in the way of the run" },
        html: `<!doctype html><svg xmlns="http://www.w3.org/2000/svg" width="1200" height="900" viewBox="${x} ${y} ${right - x} ${top - y}">${shapes}</svg>`,
      }),
    });
    const page = pagePublicationResultSchema.parse(await published.json());
    expect(page.captureError).toBeUndefined();
    const png = readFileSync(page.capturePath!);
    writeFileSync(join(evidence, "plan.png"), png);
    expect(png.subarray(1, 4).toString()).toBe("PNG");
    expect(png.length).toBeGreaterThan(5000);

    expect(await script<boolean>(DELETE, { input: { uniqueId } })).toBe(true);
    const back = await fit();
    expect(back).toMatchObject({ ...now, answer: { verdict: first.answer!.verdict } });
    expect(named(back)).toEqual(named(first));

    const census = await ask({ kind: "census", census: { box: region.box } });
    expect(census.answer!.buckets).toContainEqual(
      expect.objectContaining({ source: "Host", category: "Ducts" }),
    );
    expect(census.answer!.buckets.map(({ source }) => source)).toContain("RevitLink");
    const under: Point = [middle[0], middle[1], middle[2] - heightFt / 2 - 0.5];
    const heights = await ask({
      kind: "probe",
      probe: { region, at: under, purpose: "RoomHeights" },
    });
    const { floor, ceiling } = heights.answer!;
    expect(floor!.z).toBeLessThan(under[2]);
    expect(ceiling!.z).toBeGreaterThan(under[2]);

    expect(await script(structure("type.Unload(null)"))).toBe("Unloaded");
    expect(await fit()).toMatchObject({
      ...{ status: "gap", asOf: "now", answer: null },
      gap: { kind: "unloaded-source", reason: expect.stringContaining("Reload the link") },
    });
    expect(await script(structure("type.Load()"))).toBe("Loaded");
    const last = await fit();
    expect(last).toMatchObject({ ...now, answer: { verdict: first.answer!.verdict } });
    expect(named(last)).toEqual(named(first));

    const { documents } = await revit.client.listDocs();
    const open = documents.find(({ key }) => key.id === doc.key)!;
    await revit.client.closeDocument(
      { documentKeyId: open.key.id, expectedFence: open.fence, saveChanges: false },
      { signal },
    );
    await expect.poll(async () => (await fit()).asOf).toBe("last-capture");
    const closed = await fit();
    expect(closed).toMatchObject({
      ...{ status: "answered", asOf: "last-capture" },
      provenance: { observedAt: last.provenance!.observedAt },
      answer: { verdict: last.answer!.verdict },
    });
    expect(named(closed)).toEqual(named(last));
  }),
);
