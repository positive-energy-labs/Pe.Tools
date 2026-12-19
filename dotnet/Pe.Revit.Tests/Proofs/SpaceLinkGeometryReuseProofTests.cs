using System.IO;
using Newtonsoft.Json;
using Pe.Revit.Loader.Documents;
using Pe.Revit.Space;
using Pe.Shared.RevitData.Space;

namespace Pe.Revit.Tests;

/// <summary>
///     How session memory follows Revit element versions for a link (falsifiers F4 and F5a, retargeted from the retired disk
///     pack at the J4 cutover): a capture is served only inside its own source opening and revision, every served row equals a
///     fresh capture placed by the one placement law (<see cref="Frame3.PlaceRows" />), and a moved, rotated or mirrored
///     instance places the same source-local capture. Durable reuse across restarts is the host's retained observation now.
/// </summary>
public sealed class SpaceLinkGeometryReuseProofTests {
    [Test]
    public void SessionCaptureFollowsElementVersionsAcrossReloadReloadFromAndMove(UIApplication uiApplication) {
        using var fixture = new Fixture(uiApplication.Application);
        var first = fixture.Read();
        Assert.That(first.Prims.Select(row => row.UniqueId).Distinct().Count(), Is.EqualTo(4), "Three cubes and the later far cube have geometry.");
        var n = first.Captured.Count(c => c.Local is not null);
        Assert.That(first.SessionHits, Is.Zero, "A cold link opening captures every element.");

        var repeat = fixture.Read();
        Assert.That(repeat.SessionHits, Is.EqualTo(n), "The same link opening serves every capture from session memory.");
        fixture.AssertFresh(repeat);

        fixture.Type.Unload(null);
        fixture.Type.Reload();
        var reloaded = fixture.Read();
        Assert.That(reloaded.SessionHits, Is.Zero, "A reload is a new SDK opening: nothing captured under the old fence is served.");
        fixture.AssertFresh(reloaded);

        fixture.Type.Unload(null);
        File.Copy(fixture.Version2, fixture.LinkPath, true);
        fixture.Type.Reload();
        var newer = fixture.Read();
        Assert.That(newer.SessionHits, Is.Zero);
        Assert.That(newer.Prims.Where(row => row.UniqueId == fixture.Moved).Min(row => row.Box.MinY), Is.EqualTo(5).Within(1e-5));
        fixture.AssertFresh(newer);

        using (var transaction = new Transaction(fixture.Host, "Move link instance")) {
            transaction.Start();
            ElementTransformUtils.MoveElement(fixture.Host, fixture.Link.Id, new XYZ(3, 0, 0));
            transaction.Commit();
        }
        var moved = fixture.Read();
        Assert.That(moved.SessionHits, Is.EqualTo(newer.Captured.Count(c => c.Local is not null)), "A moved instance places the same source-local captures.");
        Assert.That(moved.Prims.Min(row => row.Box.MinX), Is.EqualTo(3).Within(1e-5));
        fixture.AssertFresh(moved);
    }

    [Test]
    public void RotatedAndMirroredInstancesPlaceCapturesAsANativeHostFrameCaptureDoes(UIApplication uiApplication) {
        using var fixture = new Fixture(uiApplication.Application, cylinder: true);
        var n = fixture.Read().Captured.Count(c => c.Local is not null);
        using (var transaction = new Transaction(fixture.Host, "Rotate link instance")) {
            transaction.Start();
            ElementTransformUtils.MoveElement(fixture.Host, fixture.Link.Id, new XYZ(7, 3, 0));
            ElementTransformUtils.RotateElement(fixture.Host, fixture.Link.Id, Line.CreateBound(new XYZ(7, 3, 0), new XYZ(7, 3, 1)), Math.PI / 6);
            transaction.Commit();
        }
        var rotated = fixture.Read();
        Assert.That(rotated.SessionHits, Is.EqualTo(n));
        Fixture.AssertNative(rotated, fixture.Elements(rotated.Doc), "rotated 30 degrees and moved");

        ElementId mirror;
        using (var transaction = new Transaction(fixture.Host, "Mirror link instance")) {
            transaction.Start();
            mirror = ElementTransformUtils.MirrorElements(fixture.Host, [fixture.Link.Id], Plane.CreateByNormalAndOrigin(XYZ.BasisX, new XYZ(50, 0, 0)), true).Single();
            transaction.Commit();
        }
        var instance = (RevitLinkInstance)fixture.Host.GetElement(mirror);
        var mirrored = new Pe.Revit.Space.Partition(2, instance.GetLinkDocument()!, SourceKind.RevitLink, instance.Id.Value(), instance.GetTotalTransform(), null, instance.UniqueId);
        mirrored.Build(0, fixture.Elements(mirrored.Doc), false);
        Assert.That(mirrored.Transform.Determinant, Is.LessThan(0), "The copy is a mirrored instance.");
        Assert.That(mirrored.SessionHits, Is.EqualTo(n));
        // A native capture through a reflection reverses winding; the one placement law repairs it (B and C swap).
        Fixture.AssertNative(mirrored, fixture.Elements(mirrored.Doc), "mirrored", reflected: true);
    }

    [Test]
    public void AnElementVersionDiffersWhereverItsGeometryDiffersAcrossSaveAsBranches(UIApplication uiApplication) {
        var application = uiApplication.Application;
        var folder = Path.Combine(Path.GetTempPath(), "pe-version-branches-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(folder);
        try {
            string Named(string name) => Path.Combine(folder, name + ".rvt");
            var source = RevitFamilyFixtureHarness.CreateProjectDocument(application);
            string cube;
            try {
                cube = Fixture.Edit(source, "Cube", d => Fixture.Cube(d, 0)).UniqueId;
                source.SaveAs(Named("P"));
            } finally { source.Close(false); }
            void Branch(string from, string to, XYZ by) {
                Fixture.Session(application, Named(from), d => Fixture.Edit(d, "Move", e => {
                    ElementTransformUtils.MoveElement(e, e.GetElement(cube).Id, by);
                    return (DirectShape)e.GetElement(cube);
                }), Named(to));
                // A later save session, so the edit is older than the file's version and would be stored.
                Fixture.Session(application, Named(to), d => Fixture.Edit(d, "Later save session", e => Fixture.Cube(e, 100)), null);
            }
            Branch("P", "A", new XYZ(5, 0, 0)); // edit, Save As A
            Branch("A", "B", new XYZ(5, 0, 0)); // edit again, Save As B
            Branch("P", "C", new XYZ(0, 5, 0)); // a sibling of A from the same parent
            var read = new[] { "A", "B", "C" }.Select(name => {
                var doc = application.OpenDocumentFile(Named(name));
                try {
                    var element = doc.GetElement(cube);
                    using var version = Document.GetDocumentVersion(doc);
                    return (Name: name, element.VersionGuid, Session: version.VersionGUID, element.get_BoundingBox(null).Min);
                } finally { doc.Close(false); }
            }).ToList();
            foreach (var r in read) TestContext.Progress.WriteLine($"{r.Name}: element {r.VersionGuid:D} file {r.Session:D} min ({r.Min.X}, {r.Min.Y}, {r.Min.Z})");
            foreach (var a in read)
            foreach (var b in read.Where(b => string.CompareOrdinal(a.Name, b.Name) < 0))
                if (!a.Min.IsAlmostEqualTo(b.Min))
                    Assert.That(a.VersionGuid, Is.Not.EqualTo(b.VersionGuid), $"{a.Name} and {b.Name} hold different geometry under one VersionGuid.");
            Assert.That(read.Select(r => r.VersionGuid).Distinct().Count(), Is.EqualTo(3));
        } finally { Directory.Delete(folder, true); }
    }

    private sealed class Fixture : IDisposable {
        private readonly string _folder = Path.Combine(Path.GetTempPath(), "pe-link-reuse-" + Guid.NewGuid().ToString("N"));
        public string Version1 => Path.Combine(this._folder, "v1.rvt");
        public string Version2 => Path.Combine(this._folder, "v2.rvt");
        public string LinkPath => Path.Combine(this._folder, "link.rvt");
        public Document Host { get; }
        public RevitLinkInstance Link { get; }
        public RevitLinkType Type => (RevitLinkType)this.Host.GetElement(this.Link.GetTypeId());
        public string Moved { get; }

        private readonly bool _cubesOnly;

        public Fixture(Autodesk.Revit.ApplicationServices.Application application, bool cubesOnly = false, bool cylinder = false) {
            this._cubesOnly = cubesOnly;
            Directory.CreateDirectory(this._folder);
            try {
            // An element edited in a file's last save session carries the document version GUID the link loads with
            // (all 83 elements of a one-session file did, R2026), and is never stored. So each version ends with a
            // separate save session that only adds a far cube, and the cubes under test are older than it.
            var source = RevitFamilyFixtureHarness.CreateProjectDocument(application);
            try {
                this.Moved = Edit(source, "Create link cubes", d => { var a = Cube(d, 0); Cube(d, 10); Cube(d, 20); if (cylinder) Cylinder(d, 40); return a; }).UniqueId;
                source.SaveAs(this.Version1);
            } finally { source.Close(false); }
            Session(application, this.Version1, d => Edit(d, "Later save session", e => Cube(e, 100)), null);
            Session(application, this.Version1, d => Edit(d, "Move one cube", e => {
                ElementTransformUtils.MoveElement(e, e.GetElement(this.Moved).Id, new XYZ(0, 5, 0));
                return (DirectShape)e.GetElement(this.Moved);
            }), this.Version2);
            Session(application, this.Version2, d => Edit(d, "Later save session", e => Cube(e, 200)), null);
            File.Copy(this.Version1, this.LinkPath);
            this.Host = RevitFamilyFixtureHarness.CreateProjectDocument(application);
            using var place = new Transaction(this.Host, "Link cubes");
            place.Start();
            using var options = new RevitLinkOptions(false);
            var type = RevitLinkType.Create(this.Host, ModelPathUtils.ConvertUserVisiblePathToModelPath(this.LinkPath), options);
            this.Link = RevitLinkInstance.Create(this.Host, type.ElementId);
            place.Commit();
            } catch {
                this.Host?.Close(false);
                if (Directory.Exists(this._folder)) Directory.Delete(this._folder, true);
                throw;
            }
        }

        /// <summary>One verb-shaped read of the whole link, as <c>SpaceWorld.Prepare</c> builds a link partition.</summary>
        public Pe.Revit.Space.Partition Read() {
            var doc = this.Link.GetLinkDocument()!;
            var partition = new Pe.Revit.Space.Partition(1, doc, SourceKind.RevitLink, this.Link.Id.Value(), this.Link.GetTotalTransform(), null, this.Link.UniqueId);
            partition.Build(0, this.Elements(doc), false);
            return partition;
        }

        public IList<Element> Elements(Document doc) {
            using var collector = new FilteredElementCollector(doc).WhereElementIsNotElementType();
            return collector.ToElements().Where(e => !this._cubesOnly || e is DirectShape).ToList();
        }

        /// <summary>Every served row and triangle equals a fresh link-frame capture placed by the one placement law.</summary>
        public void AssertFresh(Pe.Revit.Space.Partition partition) {
            var rows = new List<PrimRow>();
            var triangles = new List<Tri>();
            foreach (var element in this.Elements(partition.Doc).Where(Ingest.Allowed)) {
                var (own, mesh) = (new List<PrimRow>(), new List<Tri>());
                Ingest.Element(element, 0, 0, mesh, Transform.Identity, own, new GeometryRead(), false);
                var (placedRows, placedTris) = SpaceAcquisitionStore.Place(new SpaceAcquisitionStore.LocalGeometry(own.ToArray(), mesh.ToArray(),
                    AcquisitionOutcome.Acquired, AcquisitionReason.None), partition.Source, partition.Transform, includeCurves: false);
                triangles.AddRange(placedTris.Select(t => t with { Prim = rows.Count + t.Prim }));
                rows.AddRange(placedRows);
            }
            Assert.That(JsonConvert.SerializeObject(partition.Prims), Is.EqualTo(JsonConvert.SerializeObject(rows)), "Served rows equal fresh rows.");
            Assert.That(partition.Tris, Is.EqualTo(triangles.ToArray()), "Served triangles equal fresh triangles.");
        }

        /// <summary>Served rows and triangles against a capture made natively in the host frame (<see cref="Ingest.Element" /> with
        ///     the instance transform), which a placed link-frame record must equal, Medium or Fine choice included.</summary>
        public static void AssertNative(Pe.Revit.Space.Partition partition, IEnumerable<Element> elements, string what, bool reflected = false) {
            var (rows, triangles) = (new List<PrimRow>(), new List<Tri>());
            foreach (var element in elements.Where(Ingest.Allowed)) {
                var (own, mesh) = (new List<PrimRow>(), new List<Tri>());
                Ingest.Element(element, 0, 0, mesh, partition.Transform, own, new GeometryRead(), false);
                triangles.AddRange(mesh.Select(t => reflected ? t with { B = t.C, C = t.B, Prim = rows.Count + t.Prim } : t with { Prim = rows.Count + t.Prim }));
                rows.AddRange(own);
            }
            var served = partition.Tris;
            var diff = served.Length == triangles.Count
                ? served.Zip(triangles, (s, f) => new[] { s.A - f.A, s.B - f.B, s.C - f.C }.Max(d => d.Length())).DefaultIfEmpty(0).Max()
                : double.NaN;
            var boxes = partition.Prims.Length == rows.Count
                ? partition.Prims.Zip(rows, (s, f) => new[] {
                    s.Box.MinX - f.Box.MinX, s.Box.MinY - f.Box.MinY, s.Box.MinZ - f.Box.MinZ,
                    s.Box.MaxX - f.Box.MaxX, s.Box.MaxY - f.Box.MaxY, s.Box.MaxZ - f.Box.MaxZ
                }.Max(Math.Abs)).DefaultIfEmpty(0).Max()
                : double.NaN;
            TestContext.Progress.WriteLine($"{what}: rows {partition.Prims.Length}/{rows.Count} native, triangles {served.Length}/{triangles.Count} native, "
                                      + $"max vertex diff {diff:E2} ft, max box diff {boxes:E2} ft");
            Assert.That((partition.Prims.Length, served.Length), Is.EqualTo((rows.Count, triangles.Count)), $"{what}: the same tessellation was chosen");
            Assert.That(diff, Is.LessThan(1e-5), $"{what}: placed vertices equal native ones");
            Assert.That(boxes, Is.LessThan(1e-5), $"{what}: placed row boxes equal native ones");
        }

        public void Dispose() {
            this.Host.Close(false);
            if (Directory.Exists(this._folder)) Directory.Delete(this._folder, true);
        }

        internal static void Session(Autodesk.Revit.ApplicationServices.Application application, string path, Action<Document> edit, string? saveAs) {
            var doc = application.OpenDocumentFile(path);
            try {
                edit(doc);
                if (saveAs is null) doc.Save(); else doc.SaveAs(saveAs);
            } finally { doc.Close(false); }
        }

        internal static T Edit<T>(Document doc, string name, Func<Document, T> edit) {
            using var transaction = new Transaction(doc, name);
            transaction.Start();
            var shape = edit(doc);
            transaction.Commit();
            return shape;
        }

        private static DirectShape Cylinder(Document doc, double x) {
            var loop = new CurveLoop();
            loop.Append(Arc.Create(new XYZ(x, 0, 0), 1, 0, Math.PI, XYZ.BasisX, XYZ.BasisY));
            loop.Append(Arc.Create(new XYZ(x, 0, 0), 1, Math.PI, 2 * Math.PI, XYZ.BasisX, XYZ.BasisY));
            var shape = DirectShape.CreateElement(doc, new ElementId(BuiltInCategory.OST_GenericModel));
            shape.SetShape([GeometryCreationUtilities.CreateExtrusionGeometry([loop], XYZ.BasisZ, 2)]);
            return shape;
        }

        internal static DirectShape Cube(Document doc, double x) {
            var points = new[] { new XYZ(x, 0, 0), new XYZ(x + 1, 0, 0), new XYZ(x + 1, 1, 0), new XYZ(x, 1, 0) };
            var loop = new CurveLoop();
            for (var i = 0; i < points.Length; i++) loop.Append(Line.CreateBound(points[i], points[(i + 1) % points.Length]));
            var shape = DirectShape.CreateElement(doc, new ElementId(BuiltInCategory.OST_GenericModel));
            shape.SetShape([GeometryCreationUtilities.CreateExtrusionGeometry([loop], XYZ.BasisZ, 1)]);
            return shape;
        }
    }
}
