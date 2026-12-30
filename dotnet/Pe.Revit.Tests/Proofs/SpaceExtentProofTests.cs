using System.Globalization;
using System.Numerics;
using Newtonsoft.Json;
using Pe.Revit.Space;
using Pe.Shared.RevitData.Space;
using Pe.Space;

namespace Pe.Revit.Tests.Proofs;

[TestFixture]
public sealed class SpaceExtentProofTests {
    private const string ModelVariable = "PE_SPACE_EXTENT_MODEL";
    private const string BoxVariable = "PE_SPACE_EXTENT_BOX";
    private const string OutputVariable = "PE_SPACE_EXTENT_OUTPUT";

    [Test]
    public void RotatedLinkExtentHoldsItsTrianglesAndSurvivesRegionReuse(UIApplication uiApplication) {
        var path = Path.Combine(Path.GetTempPath(), "space-extent-" + Guid.NewGuid().ToString("N") + ".rvt");
        var source = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
        try {
            using (var transaction = new Transaction(source, "Wedge")) {
                transaction.Start(); Wedge(source); transaction.Commit();
            }
            source.SaveAs(path);
        } finally { source.Close(false); }
        var document = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
        try {
            using (var transaction = new Transaction(document, "Link turned 30 degrees")) {
                transaction.Start();
                using var options = new RevitLinkOptions(false);
                var type = RevitLinkType.Create(document, ModelPathUtils.ConvertUserVisiblePathToModelPath(path), options).ElementId;
                var link = RevitLinkInstance.Create(document, type);
                using var axis = Line.CreateBound(XYZ.Zero, XYZ.BasisZ);
                ElementTransformUtils.RotateElement(document, link.Id, axis, Math.PI / 6);
                transaction.Commit();
            }
            var world = SpaceWorld.Prepare(document, new Aabb(-20, -20, -20, 20, 20, 20));
            var facts = Check(world);
            Assert.That(facts.OffAxisLinkRows, Is.GreaterThan(0), "no row came from a link turned off 90 degrees");
            Assert.That(facts.Outside, Is.Empty);
            Assert.That(facts.NarrowEntries, Is.Empty);

            var row = world.Partitions.Single(p => p.Kind != SourceKind.Host).Prims.Single();
            var extent = row.Extent!.Value;
            Assert.That(extent.MaxY - row.Box.MaxY, Is.GreaterThan(1), "the turned box reaches past the wedge");
            var beyond = SpaceWorld.Prepare(document, extent with { MinY = row.Box.MaxY + .5, MaxY = extent.MaxY - .1 });
            Assert.That(beyond.Reused, Is.True, "the second ask is served from the first region");
            Assert.That(beyond.Partitions.SelectMany(p => p.Prims).Select(r => r.UniqueId), Does.Contain(row.UniqueId),
                "a reused region keeps an element that only its extent brings into reach");
        } finally {
            document.Close(false);
            if (File.Exists(path)) File.Delete(path);
        }
    }

    [Test]
    public void EveryElementBoxOfALocalModelHoldsItsPlacedTriangles(UIApplication uiApplication) {
        var path = Environment.GetEnvironmentVariable(ModelVariable);
        var box = (Environment.GetEnvironmentVariable(BoxVariable) ?? "").Split(',');
        if (string.IsNullOrWhiteSpace(path) || !File.Exists(path) || box.Length != 6)
            Assert.Ignore($"Did not run: {ModelVariable} must name a local model copy and {BoxVariable} the corridor as minX,minY,minZ,maxX,maxY,maxZ in host feet.");
        var b = box.Select(v => double.Parse(v, CultureInfo.InvariantCulture)).ToArray();
        var document = uiApplication.Application.OpenDocumentFile(path);
        try {
            var facts = Check(SpaceWorld.Prepare(document, new Aabb(b[0], b[1], b[2], b[3], b[4], b[5])));
            TestContext.WriteLine(JsonConvert.SerializeObject(facts with { Open = [] }, Formatting.Indented));
            if (Environment.GetEnvironmentVariable(OutputVariable) is { Length: > 0 } output)
                File.WriteAllText(output, JsonConvert.SerializeObject(facts, Formatting.Indented));
            Assert.That(facts.UnreadElements, Is.Zero, "an element Revit did not read leaves the whole search unknown");
            Assert.That(facts.Rows, Is.GreaterThan(0), "no shape was read in the corridor");
            Assert.That(facts.Outside, Is.Empty, "triangles outside the box Revit reports");
            Assert.That(facts.NarrowEntries, Is.Empty, "region entries narrower than an extent they hold");
        } finally { document.Close(false); }
    }

    private sealed record Facts(int Rows, int OffAxisLinkRows, IReadOnlyDictionary<string, int> Shapes,
        IReadOnlyList<string> Outside, IReadOnlyList<string> NarrowEntries, int UnreadElements, int UnreadLinks, IReadOnlyList<PrimRow> Open);

    private static Facts Check(World world) {
        var rows = 0;
        var offAxis = 0;
        var shapes = new SortedDictionary<string, int>(StringComparer.Ordinal);
        var outside = new List<string>();
        var narrow = new List<string>();
        var open = new List<PrimRow>();
        foreach (var p in world.Partitions) {
            var x = p.Transform.BasisX;
            var turned = p.Kind != SourceKind.Host && Math.Min(Math.Abs(x.X), Math.Abs(x.Y)) > 1e-3;
            for (var i = 0; i < p.Prims.Length; i++) {
                var row = p.Prims[i];
                if (row.Kind == PrimKind.Curve2D) continue;
                rows++;
                if (turned) offAxis++;
                var faces = p.Tris.AsSpan(p.Starts[i], p.Starts[i + 1] - p.Starts[i]).ToArray();
                var closed = Closed(faces);
                if (!closed || row.Kind != PrimKind.Solid) open.Add(row);
                var raw = p.Doc.GetElement(row.UniqueId).ElementBounds(p.Transform);
                var key = $"{p.Kind} | {row.Category} | {row.Kind} | {(closed ? "closed" : "OPEN")} | "
                    + $"{(raw is null ? "NO element box" : "element box")} | {(row.Extent is null ? "NO extent" : "extent")}";
                shapes[key] = shapes.TryGetValue(key, out var n) ? n + 1 : 1;
                if (raw is not { } held) continue;
                var magnitude = new[] { row.Box.MinX, row.Box.MinY, row.Box.MinZ, row.Box.MaxX, row.Box.MaxY, row.Box.MaxZ }.Max(Math.Abs);
                var error = Math.Max(1, 2 * Math.Sqrt(3) * magnitude + p.Transform.Origin.GetLength()) / (1 << 23);
                var lost = faces.Count(t => !held.Expand(error).Contains(Aabb.Empty.Include(t.A).Include(t.B).Include(t.C)));
                if (lost > 0) outside.Add($"{p.Kind} {row.Category} {row.ElementId}: {lost} of {faces.Length} triangles, error allowed {error:G3} ft");
            }
            var extents = p.Prims.Where(r => r.Extent is not null).ToLookup(r => r.UniqueId, r => r.Extent!.Value);
            narrow.AddRange(p.SessionEntries
                .Where(e => extents[e.Acquisition.SubjectUniqueId].Any(x => e.HostBox is not { } host || !host.Contains(x)))
                .Select(e => $"{p.Kind} {e.Category} {e.ElementId}"));
        }
        return new(rows, offAxis, shapes, outside, narrow, world.UnreadElements, world.UnreadLinks.Count, open);
    }

    private static bool Closed(Tri[] faces) {
        var edges = new Dictionary<(Vector3, Vector3), int>();
        foreach (var t in faces)
            foreach (var edge in new[] { (t.A, t.B), (t.B, t.C), (t.C, t.A) })
                edges[edge] = edges.TryGetValue(edge, out var n) ? n + 1 : 1;
        return edges.All(e => edges.TryGetValue((e.Key.Item2, e.Key.Item1), out var back) && back == e.Value);
    }

    private static void Wedge(Document document) {
        using var loop = new CurveLoop();
        XYZ[] points = [new(0, 0, 0), new(4, 0, 0), new(0, 4, 0)];
        for (var i = 0; i < points.Length; i++) loop.Append(Line.CreateBound(points[i], points[(i + 1) % points.Length]));
        using var solid = GeometryCreationUtilities.CreateExtrusionGeometry([loop], XYZ.BasisZ, 2);
        DirectShape.CreateElement(document, new ElementId(BuiltInCategory.OST_GenericModel)).SetShape([solid]);
    }
}
