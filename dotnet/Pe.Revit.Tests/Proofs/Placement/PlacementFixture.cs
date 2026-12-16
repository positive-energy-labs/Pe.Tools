using Autodesk.Revit.DB.Mechanical;
using Autodesk.Revit.DB.Plumbing;
using Autodesk.Revit.DB.Structure;
using Newtonsoft.Json;
using Pe.Revit.Extensions.FamDocument;
using Pe.Revit.Placement;
using Pe.Revit.Scripting.Execution;
using Pe.Shared.HostContracts.Scripting;
using System.IO;

namespace Pe.Revit.Tests;

/// <summary>One disposable mechanical project per test (or a reopened copy of its own fixture). Readbacks come
/// from the model: tags, marks, live lines and connector references, never from a Placement report.</summary>
internal sealed class PlacementFixture : IDisposable {
    internal const string DraftTag = "PEA-TK-PLACE", KeptTag = "PEA-TK-DONE";
    internal readonly Document Doc;
    internal readonly Level Level;
    internal readonly string DirectoryPath;
    internal readonly DuctPlacer Placer;
    private readonly UIApplication _ui;
    private readonly string _rect, _round;
    internal double Z => Level.ProjectElevation + 9;
    /// <summary>The solve record bound to the draft in the model (DraftIdentity), or null.</summary>
    internal SolveDto? Record => DraftIdentity.Read(Doc);
    internal Duct[] Placeholders => Ducts(BuiltInCategory.OST_PlaceHolderDucts, DraftTag);
    internal Duct[] Real => Ducts(BuiltInCategory.OST_DuctCurves, DraftTag);
    internal Element[] Fittings => new FilteredElementCollector(Doc).OfCategory(BuiltInCategory.OST_DuctFitting)
        .WhereElementIsNotElementType().ToArray();

    internal PlacementFixture(UIApplication ui, string? root = null, string? reopen = null) {
        _ui = ui;
        var app = ui.Application;
        RevitTestFailureGuard.EnsureInstalled(app);
        DirectoryPath = root ?? RevitFamilyFixtureHarness.CreateTemporaryOutputDirectory("placement");
        Doc = reopen == null ? app.NewProjectDocument(Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData),
            $@"Autodesk\RVT {app.VersionNumber}\Templates\English-Imperial\Mechanical-Default.rte"))
            : app.OpenDocumentFile(reopen);
        try {
            Level = All<Level>().OrderBy(l => l.ProjectElevation).First();
            _rect = TypeName(ConnectorProfileType.Rectangular);
            _round = TypeName(ConnectorProfileType.Round);
            Placer = new DuctPlacer(Doc, Level.Id.Value().ToString(), imageDir: Path.Combine(DirectoryPath, "img"));
            Console.WriteLine($"[model] {Doc.PathName} {Doc.Title} level={Level.Name} z={Z} types={_rect}, {_round}");
        } catch { Doc.Close(false); throw; }
    }

    public void Dispose() => Assert.That(Doc.Close(false), Is.True);
    private IEnumerable<T> All<T>() where T : Element => new FilteredElementCollector(Doc).OfClass(typeof(T)).Cast<T>();
    private string TypeName(ConnectorProfileType shape) => All<DuctType>()
        .Where(t => t.Shape == shape && t.RoutingPreferenceManager.GetNumberOfRules(RoutingPreferenceRuleGroupType.Elbows) > 0)
        .OrderByDescending(t => t.Name.Contains("Tap")).First().Id.Value().ToString();
    internal static string? Tag(Element e) => e.get_Parameter(BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS)?.AsString();
    internal static string? Mark(Element e) => e.get_Parameter(BuiltInParameter.ALL_MODEL_MARK)?.AsString();
    internal Duct[] Ducts(BuiltInCategory category, string tag) => new FilteredElementCollector(Doc)
        .OfCategory(category).WhereElementIsNotElementType().OfType<Duct>().Where(d => Tag(d) == tag).ToArray();
    internal static Line LineOf(Duct duct) => (Line)((LocationCurve)duct.Location).Curve;

    /// <summary>Every MEP element and every tagged element: UniqueId, category, tag, mark and live endpoints.</summary>
    internal string[] Snapshot() {
        var rows = new FilteredElementCollector(Doc).WhereElementIsNotElementType()
            .Where(e => e is MEPCurve or FamilyInstance || Tag(e) is DraftTag or KeptTag)
            .Select(e => $"{e.UniqueId} {e.Category?.Name} {Tag(e)} {Mark(e)} " +
                (e.Location is LocationCurve lc ? $"{lc.Curve.GetEndPoint(0)} -> {lc.Curve.GetEndPoint(1)}" : ""))
            .OrderBy(x => x).ToArray();
        Console.WriteLine("[readback] " + string.Join("\n", rows));
        return rows;
    }

    internal string Intent(double y = 0, long[]? terminals = null, bool connect = true, object? constraints = null,
        string name = "local", double elevation = 9, string system = "Supply Air", double[]? from = null, double[]? to = null) =>
        JsonConvert.SerializeObject(new {
            name, system,
            trunk = new { ductType = _rect, size = "12x8", elevationFt = elevation, from = from ?? [0d, y], to = to ?? [20d, y] },
            branches = new { ductType = _round, connect, terminals = terminals ?? [], sizeIn = 8 },
            constraints = constraints ?? new { clearanceIn = 2 }
        });

    internal VerbRoute Verbs() => Placer.Verbs(trunkType: _rect, branchType: _round);
    internal string Solve(string intent) => Write(() => Placer.Solve(intent));

    internal string Write(Func<string> action) {
        using var tx = new Transaction(Doc, "Placement disposable proof");
        Assert.That(tx.Start(), Is.EqualTo(TransactionStatus.Started));
        var result = action();
        Console.WriteLine(result);
        Assert.That(tx.Commit(), Is.EqualTo(TransactionStatus.Committed));
        return result;
    }

    internal void Edit(Action action) => Write(() => { action(); return ""; });

    /// <summary>Runs a Pea script the way Pea does (WriteTransaction), with `placer` bound to this fixture's level.</summary>
    internal ExecuteRevitScriptData Script(string action) {
        var script = $$"""
            using Pe.Revit.Placement;
            var placer = new DuctPlacer(doc!, "{{Level.Id.Value()}}");
            {{action}}
            """;
        var request = new ExecuteRevitScriptRequest(script, PermissionMode: ScriptPermissionMode.WriteTransaction);
        var result = RevitScriptExecutionService.CreateDefault(() => _ui).Execute(Doc, request, Guid.NewGuid().ToString("N"));
        Console.WriteLine($"[script] {result.Status} {result.Output}\n" +
            string.Join("\n", result.Diagnostics.Select(d => d.Message)) +
            $"\n[changes] {result.Changes?.Summary} undo={result.Changes?.Undo} kept={result.Changes?.Kept}" +
            $"\n[failures] {string.Join("; ", (result.Failures ?? []).Select(f => $"{f.Severity} {f.Outcome} {f.Message}"))}");
        return result;
    }

    /// <summary>A caught refusal: the script commits, its failing call left nothing behind, and no error stands.</summary>
    internal static void CaughtCleanly(ExecuteRevitScriptData result) {
        Assert.That(result.Status, Is.EqualTo(ScriptExecutionStatus.Succeeded));
        Assert.That(result.Changes, Is.Not.Null);
        Assert.That(result.Changes!.Kept, Is.True, result.Changes.Summary);
        Assert.That(result.Changes.Added.Total + result.Changes.Deleted.Total, Is.Zero, result.Changes.Summary);
        Assert.That((result.Failures ?? []).Where(f => f.Severity == "Error"), Is.Empty);
    }

    /// <summary>An escaped refusal: the script fails and the host rolls the whole run back, so nothing is kept.</summary>
    internal static void EscapedRolledBack(ExecuteRevitScriptData result) {
        Assert.That(result.Status, Is.EqualTo(ScriptExecutionStatus.RuntimeFailed));
        Assert.That(result.Changes, Is.Not.Null);
        Assert.That(result.Changes!.Kept, Is.False, result.Changes.Summary);
        Assert.That(result.Changes.Undo, Is.Null, "a rolled-back run leaves no undo entry");
        Assert.That((result.Failures ?? []).Where(f => f.Outcome == ScriptFailureOutcome.Committed), Is.Empty);
    }

    internal static int Index(Duct d) => int.Parse(Mark(d)!.Split('#')[1]);

    /// <summary>A C# string literal for an intent JSON (JSON string escapes are valid C# escapes).</summary>
    internal static string Literal(string json) => JsonConvert.SerializeObject(json);

    internal Pipe CrossPipe(double y, double z, double halfLength = 2, double x = 10) {
        var pipe = Pipe.Create(Doc, All<PipingSystemType>().First(t => t.SystemClassification == MEPSystemClassification.DomesticColdWater).Id,
            All<PipeType>().First().Id, Level.Id, new XYZ(x, y - halfLength, z), new XYZ(x, y + halfLength, z));
        pipe.get_Parameter(BuiltInParameter.RBS_PIPE_DIAMETER_PARAM).Set(2d / 12);
        return pipe;
    }

    internal Pipe RiserPipe(double x, double y, double z0, double z1) {
        var pipe = Pipe.Create(Doc, All<PipingSystemType>().First(t => t.SystemClassification == MEPSystemClassification.DomesticColdWater).Id,
            All<PipeType>().First().Id, Level.Id, new XYZ(x, y, z0), new XYZ(x, y, z1));
        pipe.get_Parameter(BuiltInParameter.RBS_PIPE_DIAMETER_PARAM).Set(2d / 12);
        return pipe;
    }

    /// <summary>A 30 ft basic wall along the plan line <paramref name="from" />-<paramref name="to" /> on the fixture
    /// level whose Comments carry the draft tag: a foreign element that only looks like a Placement member.</summary>
    internal Wall TaggedWall(XYZ from, XYZ to) {
        var type = All<WallType>().First(t => t.Kind == WallKind.Basic);
        var wall = Wall.Create(Doc, Line.CreateBound(new XYZ(from.X, from.Y, Level.Elevation), new XYZ(to.X, to.Y, Level.Elevation)),
            type.Id, Level.Id, 30, 0, false, false);
        Assert.That(wall.get_Parameter(BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS).Set(DraftTag), Is.True);
        return wall;
    }

    /// <summary>A duct placeholder someone drew and tagged by hand: the draft tag in its Comments, no Placement stamp.</summary>
    internal Duct ManualPlaceholder(XYZ from, XYZ to) {
        var system = All<MechanicalSystemType>().First(t => t.SystemClassification == MEPSystemClassification.SupplyAir);
        var duct = Duct.CreatePlaceholder(Doc, system.Id, long.Parse(_rect).ToElementId(), Level.Id, from, to);
        Assert.That(duct.get_Parameter(BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS).Set(DraftTag), Is.True);
        return duct;
    }

    /// <summary>An axis-aligned solid box (a Generic Model DirectShape) between <paramref name="min" /> and
    /// <paramref name="max" />: an obstacle of any thinness Revit will accept.</summary>
    internal DirectShape Box(XYZ min, XYZ max) {
        using var loop = new CurveLoop();
        XYZ[] corners = [new(min.X, min.Y, min.Z), new(max.X, min.Y, min.Z), new(max.X, max.Y, min.Z), new(min.X, max.Y, min.Z)];
        for (var i = 0; i < 4; i++) loop.Append(Line.CreateBound(corners[i], corners[(i + 1) % 4]));
        using var solid = GeometryCreationUtilities.CreateExtrusionGeometry([loop], XYZ.BasisZ, max.Z - min.Z);
        var shape = DirectShape.CreateElement(Doc, new ElementId(BuiltInCategory.OST_GenericModel));
        shape.SetShape([solid]);
        // A new DirectShape has no bounds until the open transaction regenerates (mk-cut-5: read before this, null).
        Doc.Regenerate();
        var box = shape.get_BoundingBox(null);
        Assert.That(box, Is.Not.Null, $"DirectShape {shape.Id.Value()} has no bounds after regeneration");
        Console.WriteLine($"[box] {shape.Id.Value()} {box.Min} -> {box.Max}");
        return shape;
    }

    /// <summary>Reloads <paramref name="family" /> over itself with one more solid: a collar box around every form,
    /// nested instance and connector it holds, <paramref name="by" /> ft past them on every side. Every placed
    /// instance (at any axis-aligned rotation) then reaches that far past its stock body on every face.</summary>
    internal void Collar(Family family, double by) {
        Assert.That(family.IsEditable, Is.True, $"family '{family.Name}' cannot be edited");
        var edit = Doc.EditFamily(family);
        try {
            using (var tx = new Transaction(edit, "Collar past every face")) {
                Assert.That(tx.Start(), Is.EqualTo(TransactionStatus.Started));
                var points = new FilteredElementCollector(edit).WhereElementIsNotElementType()
                    .Where(e => e is GenericForm or FamilyInstance).Select(e => e.get_BoundingBox(null)).Where(b => b != null)
                    .SelectMany(b => new[] { b.Min, b.Max })
                    .Concat(new FilteredElementCollector(edit).OfClass(typeof(ConnectorElement)).Cast<ConnectorElement>().Select(c => c.Origin))
                    .ToList();
                Assert.That(points, Is.Not.Empty, $"family '{family.Name}' has no forms or connectors to collar");
                XYZ lo = new(points.Min(p => p.X) - by, points.Min(p => p.Y) - by, points.Min(p => p.Z) - by),
                    hi = new(points.Max(p => p.X) + by, points.Max(p => p.Y) + by, points.Max(p => p.Z) + by);
                Console.WriteLine($"[collar] '{family.Name}' family frame {lo} -> {hi}");
                var plane = SketchPlane.Create(edit, Plane.CreateByNormalAndOrigin(XYZ.BasisZ, new XYZ(0, 0, lo.Z)));
                XYZ[] corners = [new(lo.X, lo.Y, lo.Z), new(hi.X, lo.Y, lo.Z), new(hi.X, hi.Y, lo.Z), new(lo.X, hi.Y, lo.Z)];
                var profile = new CurveArray();
                for (var i = 0; i < 4; i++) profile.Append(Line.CreateBound(corners[i], corners[(i + 1) % 4]));
                var loops = new CurveArrArray();
                loops.Append(profile);
                edit.FamilyCreate.NewExtrusion(true, loops, plane, hi.Z - lo.Z);
                Assert.That(tx.Commit(), Is.EqualTo(TransactionStatus.Committed));
            }
            // DefaultFamilyLoadOptions answers OnFamilyFound with overwrite = true: the loaded family is replaced.
            edit.LoadFamily(Doc, new DefaultFamilyLoadOptions());
        } finally { edit.Close(false); }
    }

    /// <summary>A one-port box terminal, 1 ft square and <paramref name="heightFt" /> tall, whose round 8 in connector
    /// sits exactly at (x, 10, Z + <paramref name="topFt" />) on its top face, facing up.</summary>
    internal long Terminal(double x = 10, DuctSystemType system = DuctSystemType.SupplyAir, double heightFt = 1, double topFt = -3) {
        var family = RevitFamilyFixtureHarness.CreateFamilyDocument(_ui.Application, BuiltInCategory.OST_DuctTerminal, "PlacementTerminal");
        Family loaded;
        try {
            using (var tx = new Transaction(family, "Single port air terminal")) {
                tx.Start();
                var plane = SketchPlane.Create(family, Plane.CreateByNormalAndOrigin(XYZ.BasisZ, XYZ.Zero));
                XYZ[] corners = [new(-0.5, -0.5, 0), new(0.5, -0.5, 0), new(0.5, 0.5, 0), new(-0.5, 0.5, 0)];
                var profile = new CurveArray();
                for (var i = 0; i < 4; i++) profile.Append(Line.CreateBound(corners[i], corners[(i + 1) % 4]));
                var loops = new CurveArrArray();
                loops.Append(profile);
                var box = family.FamilyCreate.NewExtrusion(true, loops, plane, heightFt);
                family.Regenerate();
                var face = box.get_Geometry(new Options { ComputeReferences = true }).OfType<Solid>()
                    .SelectMany(s => s.Faces.OfType<PlanarFace>()).Single(p => p.FaceNormal.Z > 0.99);
                var duct = ConnectorElement.CreateDuctConnector(family, system, ConnectorProfileType.Round, face.Reference);
                duct.get_Parameter(BuiltInParameter.CONNECTOR_DIAMETER).Set(8d / 12);
                duct.get_Parameter(BuiltInParameter.RBS_DUCT_FLOW_DIRECTION_PARAM).Set((int)FlowDirectionType.In);
                Assert.That(tx.Commit(), Is.EqualTo(TransactionStatus.Committed));
            }
            loaded = family.LoadFamily(Doc, new DefaultFamilyLoadOptions());
        } finally { family.Close(false); }
        long id = 0;
        var at = new XYZ(x, 10, Z + topFt);
        Edit(() => {
            var symbol = (FamilySymbol)Doc.GetElement(loaded.GetFamilySymbolIds().Single());
            if (!symbol.IsActive) symbol.Activate();
            var fi = Doc.Create.NewFamilyInstance(at, symbol, Level, StructuralType.NonStructural);
            Doc.Regenerate();
            id = fi.Id.Value();
            ElementTransformUtils.MoveElement(Doc, fi.Id, at - Port(id).Origin);
        });
        var port = Port(id);
        Console.WriteLine($"[terminal] {id} {port.Owner.UniqueId} {port.Origin} {port.CoordinateSystem.BasisZ} radius={port.Radius}");
        Assert.That(port.Origin.DistanceTo(at), Is.LessThan(1e-5));
        Assert.That(port.CoordinateSystem.BasisZ.DotProduct(XYZ.BasisZ), Is.GreaterThan(0.99));
        Assert.That(port.IsConnected, Is.False);
        return id;
    }

    internal Connector Port(long id) => ((FamilyInstance)Doc.GetElement(id.ToElementId())).MEPModel.ConnectorManager
        .Connectors.Cast<Connector>().Single(p => p.Domain == Domain.DomainHvac && p.ConnectorType == ConnectorType.End);

    internal static Connector[] Ports(Element e) {
        var manager = e is Duct duct ? duct.ConnectorManager : ((FamilyInstance)e).MEPModel.ConnectorManager;
        return manager.Connectors.Cast<Connector>().Where(c => c.Domain == Domain.DomainHvac
            && c.ConnectorType is ConnectorType.End or ConnectorType.Curve).ToArray();
    }

    /// <summary>The physical peer of a connected connector, proven from both sides. End joints meet at one point;
    /// a takeoff meets its trunk's Curve connector across the trunk wall, proven by <see cref="Tap" />.</summary>
    internal static Connector Peer(Connector port) {
        Assert.That(port.IsConnected, Is.True, $"open {port.Owner.UniqueId}/{port.Id} at {port.Origin}");
        var peer = port.AllRefs.Cast<Connector>().Single(c => c.Owner.Id != port.Owner.Id
            && c.ConnectorType is ConnectorType.End or ConnectorType.Curve && c.IsConnectedTo(port));
        Console.WriteLine($"[pair] {port.Owner.UniqueId}/{port.Id} {port.Origin} <-> {peer.Owner.UniqueId}/{peer.Id} {peer.Origin}");
        Assert.That(port.IsConnectedTo(peer) && peer.IsConnectedTo(port), Is.True);
        Assert.That(peer.AllRefs.Cast<Connector>().Any(c => c.Owner.Id == port.Owner.Id && c.Id == port.Id), Is.True);
        if (port.ConnectorType == ConnectorType.Curve) Tap(port, peer);
        else if (peer.ConnectorType == ConnectorType.Curve) Tap(peer, port);
        else Assert.That(peer.Origin.DistanceTo(port.Origin), Is.LessThan(1e-5));
        return peer;
    }

    // A takeoff seats its trunk-side End connector on the trunk wall while the trunk's Curve connector stays on the
    // trunk centerline (J7 live run: 0.5 ft apart on a 12 in wide trunk). The joint is exact in the trunk frame:
    // same station along the axis, offset by half the width (side tap) or half the height (top or bottom tap).
    private static void Tap(Connector curve, Connector takeoff) {
        Assert.That(takeoff.ConnectorType, Is.EqualTo(ConnectorType.End));
        Assert.That(curve.Owner, Is.InstanceOf<Duct>());
        var trunk = (Duct)curve.Owner;
        Assert.That(trunk.DuctType.Shape, Is.EqualTo(ConnectorProfileType.Rectangular));
        var line = LineOf(trunk);
        Assert.That(Math.Abs(line.Direction.Z), Is.LessThan(1e-5), "fixture trunks are level");
        Assert.That(line.Distance(curve.Origin), Is.LessThan(1e-5), "the trunk's tap connector sits on its centerline");
        var offset = takeoff.Origin - curve.Origin;
        var along = offset.DotProduct(line.Direction);
        Assert.That(Math.Abs(along), Is.LessThan(1e-5), "the takeoff sits at its trunk connector's station");
        var across = offset - line.Direction * along;
        double side = new XYZ(across.X, across.Y, 0).GetLength(), up = Math.Abs(across.Z);
        Console.WriteLine($"[tap] side={side} up={up} trunk {trunk.Width}x{trunk.Height}");
        Assert.That(up < 1e-5 && Math.Abs(side - trunk.Width / 2) < 1e-5 || side < 1e-5 && Math.Abs(up - trunk.Height / 2) < 1e-5,
            Is.True, $"the takeoff sits on the trunk wall: offset {across} from a {trunk.Width}x{trunk.Height} ft trunk centerline");
    }

    internal static Connector Other(Connector entry) => Ports(entry.Owner).Single(c => c.Id != entry.Id);

    /// <summary>Walks from the terminal through every duct and fitting until the rectangular trunk; returns the tap's UniqueId.
    /// Each fixture branch stays in the plane x = <paramref name="x" />.</summary>
    internal string CheckBranch(long id, double x) {
        var port = Port(id);
        var through = new HashSet<string>();
        var branchDucts = new List<Duct>();
        while (true) {
            var entry = Peer(port);
            var e = entry.Owner;
            Assert.That(through.Add(e.UniqueId), Is.True, "connector loop");
            if (e is Duct d) {
                Assert.That(Tag(d), Is.EqualTo(DraftTag));
                Assert.That(d.IsPlaceholder, Is.False);
                var line = LineOf(d);
                if (d.DuctType.Shape == ConnectorProfileType.Rectangular) {
                    Assert.That(branchDucts, Is.Not.Empty);
                    Assert.That(port.Owner.Category.Id.Value(), Is.EqualTo((long)BuiltInCategory.OST_DuctFitting));
                    Assert.That(Peer(Other(port)).Owner.Id, Is.EqualTo(branchDucts.Last().Id));
                    Assert.That(Math.Abs(line.Direction.X), Is.EqualTo(1).Within(1e-5));
                    Assert.That(line.Distance(entry.Origin), Is.LessThan(1e-5));
                    Assert.That(entry.Origin.X, Is.EqualTo(x).Within(1e-5));
                    return port.Owner.UniqueId;
                }
                Assert.That(entry.Shape, Is.EqualTo(ConnectorProfileType.Round));
                foreach (var i in new[] { 0, 1 })
                    Assert.That(line.GetEndPoint(i).X, Is.EqualTo(x).Within(1e-5), "duct belongs to another branch");
                branchDucts.Add(d);
            } else {
                Assert.That(e.Category.Id.Value(), Is.EqualTo((long)BuiltInCategory.OST_DuctFitting));
            }
            port = Other(entry);
        }
    }
}
