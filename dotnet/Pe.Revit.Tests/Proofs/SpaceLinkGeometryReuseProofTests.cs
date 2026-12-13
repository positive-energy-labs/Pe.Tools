using System.IO;
using System.Security.Cryptography;
using System.Text;
using Newtonsoft.Json;
using Pe.Revit.Loader.Documents;
using Pe.Revit.Space;
using Pe.Shared.RevitData.Space;

namespace Pe.Revit.Tests;

/// <summary>
///     Documents how the link geometry pack follows Revit element versions (slice 1 of Space geometry reuse, falsifiers F4
///     and F5a): a record serves only an element whose live <c>VersionGuid</c> it was stored under, every served row equals a
///     fresh capture, and a corrupted pack is discarded by the tripwire before any record is served. Records are link-frame and
///     addressed by element version alone, so another file or a moved instance reuses them (kaitpw, 2026-11-27).
/// </summary>
public sealed class SpaceLinkGeometryReuseProofTests {
    [Test]
    public void LinkPackFollowsElementVersionsAcrossReloadUnloadReloadFromAndMove(UIApplication uiApplication) {
        using var fixture = new Fixture(uiApplication.Application);
        var first = fixture.Read();
        Assert.That(first.Prims.Select(row => row.UniqueId).Distinct().Count(), Is.EqualTo(4), "Three cubes and the later far cube have geometry.");
        var n = first.Reuse!.Misses;
        Assert.That(first.Reuse, Is.EqualTo(new GeometryReuse(0, n, n, 1, 0, 0, 0, false, false, false)),
            "A cold pack stores every element older than the last save session; the far cube from that session is refused.");

        var repeat = fixture.Read();
        Assert.That((repeat.Reuse!.Hits, repeat.Reuse.Appended, repeat.Reuse.Mismatched, repeat.Reuse.Discarded), Is.EqualTo((n, 0, 0, false)));
        Assert.That(repeat.Reuse.Sampled, Is.Zero, "This link lifetime's own captures are served without a sample.");
        fixture.AssertFresh(repeat);

        fixture.Type.Unload(null);
        fixture.Type.Reload();
        var reloaded = fixture.Read();
        Assert.That(reloaded.Reuse!.Sampled, Is.EqualTo(Math.Min(n, 4)), "A reload is a new lifetime: the tripwire re-read its sample before the first hit.");
        Assert.That((reloaded.Reuse.Hits, reloaded.Reuse.Appended), Is.EqualTo((n, 0)), "Unload then reload of one file reuses every element.");
        fixture.AssertFresh(reloaded);

        fixture.Type.Unload(null);
        File.Copy(fixture.Version2, fixture.LinkPath, true);
        fixture.Type.Reload();
        var newer = fixture.Read();
        Assert.That(newer.Reuse!.Sampled, Is.GreaterThan(0), "The new file is a new link lifetime: its tripwire ran before any hit.");
        Assert.That((newer.Reuse.Hits, newer.Reuse.Misses, newer.Reuse.Volatile), Is.EqualTo((n - 1, 2, 1)),
            "A new version at the same path re-reads only the moved cube and the first far cube, now older than the last save; the newest is refused.");
        Assert.That(newer.Prims.Where(row => row.UniqueId == fixture.Moved).Min(row => row.Box.MinY), Is.EqualTo(5).Within(1e-5));
        fixture.AssertFresh(newer);

        fixture.Type.LoadFrom(ModelPathUtils.ConvertUserVisiblePathToModelPath(fixture.Version1), null);
        var other = fixture.Read();
        Assert.That(other.Reuse!.Sampled, Is.GreaterThan(0), "Reload From another file re-runs the tripwire before any hit.");
        Assert.That((other.Reuse.Hits, other.Reuse.Appended), Is.EqualTo((n, 0)), "Reuse crosses Sources: Reload From another file serves every stored element version.");
        fixture.AssertFresh(other);

        using (var transaction = new Transaction(fixture.Host, "Move link instance")) {
            transaction.Start();
            ElementTransformUtils.MoveElement(fixture.Host, fixture.Link.Id, new XYZ(3, 0, 0));
            transaction.Commit();
        }
        var moved = fixture.Read();
        Assert.That((moved.Reuse!.Hits, moved.Reuse.Appended), Is.EqualTo((n, 0)), "A moved instance places the same link-frame records.");
        Assert.That(moved.Prims.Min(row => row.Box.MinX), Is.EqualTo(3).Within(1e-5));
        fixture.AssertFresh(moved);
    }

    [Test]
    public void AnIdlePrewitnessLeavesTheFirstReadNoTripwireAndItsAbsenceRunsItInline(UIApplication uiApplication) {
        using var fixture = new Fixture(uiApplication.Application);
        var n = fixture.Read().Reuse!.Appended;
        LinkedGeometryStore.Witnessed.Clear(); // as a new process
        new Pe.Revit.Space.Partition(1, fixture.Link.GetLinkDocument()!, SourceKind.RevitLink, null, Transform.Identity).Prewitness();
        var first = fixture.Read();
        Assert.That((first.Reuse!.Hits, first.Reuse.Sampled, first.Reuse.TripwireMilliseconds), Is.EqualTo((n, 0, 0.0)), "The idle pass witnessed the pack.");
        LinkedGeometryStore.Witnessed.Clear(); // no idle pass ran
        var inline = fixture.Read();
        Assert.That((inline.Reuse!.Hits, inline.Reuse.Sampled), Is.EqualTo((n, Math.Min(n, 4))), "Without it the first read runs the tripwire inline.");
        fixture.AssertFresh(first);
    }

    /// <summary>The /fans and /ducts picture's detailed context (`revit.detail.space-scene`, meshes) reads link meshes through the
    ///     pack the Space reader keeps: a second process serves them, the artifact bytes do not move, and either reader serves the other.</summary>
    [Test]
    public void SceneContextMeshesShareTheLinkPackAcrossProcessesAndWithTheSpaceReader(UIApplication uiApplication) {
        using var fixture = new Fixture(uiApplication.Application, cubesOnly: true);
        var request = new SceneRequest(Bounds: new Aabb(-1, -1, -1, 25, 2, 2), ContextRepresentation: SceneContextRepresentation.Meshes);
        (GeometryReuse Reuse, byte[] Bytes, string Elements) Capture() {
            using var bytes = new MemoryStream();
            var metadata = Scene.Write(fixture.Host, request, bytes);
            var reuse = metadata.Evidence.GeometryCost!.PerSource.Single(s => s.LinkInstanceId == fixture.Link.Id.Value()).Reuse!;
            return (reuse, bytes.ToArray(), JsonConvert.SerializeObject(metadata.Elements));
        }
        var cold = Capture();
        Assert.That((cold.Reuse.Hits, cold.Reuse.Appended), Is.EqualTo((0, 3)), "The three cubes inside the bounds are stored on the first scene.");
        LinkedGeometryStore.Witnessed.Clear(); // as a new process
        using var limitedBytes = new MemoryStream();
        var limited = Assert.Throws<InvalidOperationException>(() => Scene.Write(fixture.Host, request with { MaxTriangles = 1 }, limitedBytes));
        Assert.That(limited!.Message, Does.Contain("acquisition-budget").Or.Contain("element-acquisition-limit"),
            "An inline witness spends the scene's native triangle budget.");
        Assert.That(limitedBytes.Length, Is.Zero);
        var warm = Capture();
        Assert.That((warm.Reuse.Hits, warm.Reuse.Misses, warm.Reuse.Sampled, warm.Reuse.Mismatched, warm.Reuse.Discarded), Is.EqualTo((3, 0, 3, 0, false)),
            "The budget stop neither authorized a hit nor discarded the pack, so a later request samples and serves every cube.");
        Assert.That(warm.Bytes, Is.EqualTo(cold.Bytes), "The served scene's vertices equal the captured scene's.");
        Assert.That(warm.Elements, Is.EqualTo(cold.Elements));
        // A geometry hit alone cannot distinguish an inflated element from an id-only read.
        var partition = new Pe.Revit.Space.Partition(1, fixture.Link.GetLinkDocument()!, SourceKind.RevitLink,
            fixture.Link.Id.Value(), fixture.Link.GetTotalTransform(), null, fixture.Link.UniqueId);
        try {
            var bounds = request.Bounds!.Value;
            var plan = partition.Plan([bounds.Corners()], bounds.Corners());
            var budget = new SceneBudget(request.MaxTriangles);
            var read = partition.ResolveWarm(plan, false, bounds, budget);
            Assert.That(read.Kept, Has.Count.EqualTo(3));
            Assert.That(read.Kept.All(item => item.Live is null && item.Bounds is not null && item.Address is not null), Is.True,
                "All three candidates reached mesh ordering without loading an element.");
            var symbols = new Ingest.SymbolMeshes();
            foreach (var item in read.Kept) {
                var geometry = partition.Acquire(item, false, bounds, budget, symbols);
                Assert.That(geometry.Rows.Single().ElementId, Is.EqualTo(item.Id));
            }
            Assert.That((partition.Reuse!.Hits, budget.GeometryCalls), Is.EqualTo((3, 0)));
        } finally { partition.CloseScene(); }
        using var sliceBytes = new MemoryStream();
        var slice = Scene.Write(fixture.Host, request with { Bounds = new Aabb(0.5, -1, -1, 1.5, 2, 2) }, sliceBytes);
        var slicedLink = slice.Evidence.GeometryCost!.PerSource.Single(s => s.LinkInstanceId == fixture.Link.Id.Value());
        Assert.That(slice.Elements.Any(element => element.Handle.LinkInstanceId == fixture.Link.Id.Value()), Is.True);
        Assert.That((slicedLink.Reuse!.Hits, slicedLink.Reuse.Appended), Is.EqualTo((0, 0)),
            "A cube crossing the crop uses native bounded capture even when the pack holds its whole record.");
        var verb = fixture.Read();
        Assert.That((verb.Reuse!.Hits, verb.Reuse.Misses, verb.Reuse.Volatile), Is.EqualTo((3, 0, 1)),
            "The Space reader serves the scene's records; the far cube from the last save session is never stored.");
        fixture.AssertFresh(verb);
    }

    [Test]
    public void TheLoadedLinksFinalCloseEvictsItsWitness(UIApplication uiApplication) {
        using var tracker = new DocumentTracker(uiApplication);
        SpaceWorld.Wire(tracker);
        var fixture = new Fixture(uiApplication.Application, cubesOnly: true);
        LinkedGeometryStore.OpenLifetime link;
        try {
            _ = fixture.Read();
            link = LinkedGeometryStore.OpenLifetime.Of(fixture.Link.GetLinkDocument()!)!;
            Assert.That(link, Is.Not.Null, "The SDK names the loaded link's key and fence.");
            Assert.That(LinkedGeometryStore.Witnessed.Keys.Select(pair => pair.Lifetime), Has.Some.EqualTo(link),
                "The read's witness is held under the link's key and fence.");
        } finally { fixture.Dispose(); } // closes the host, which is the link's final close
        Assert.That(LinkedGeometryStore.Witnessed.Keys.Select(pair => pair.Lifetime.Key), Has.None.EqualTo(link.Key),
            "The loaded link's final close evicts its witnesses.");
    }

    [Test]
    public void ALinkPackRefusesAnUnwitnessedRead(UIApplication uiApplication) {
        using var fixture = new Fixture(uiApplication.Application, cubesOnly: true);
        var store = LinkedGeometryStore.ForLink(fixture.Link.GetLinkDocument()!, fixture.Link.GetTotalTransform())!;
        Assert.Throws<InvalidOperationException>(() => store.Read("any", () => throw new AssertionException("never captured"), 0),
            "A standalone read would open the shared pack without a tripwire and serve it unchecked.");
        Assert.Throws<InvalidOperationException>(() => store.Open());
    }

    [Test]
    public void ASecondLinkReadWhileAnotherHoldsThePackInOneProcessStillReusesIt(UIApplication uiApplication) {
        using var fixture = new Fixture(uiApplication.Application);
        var n = fixture.Read().Reuse!.Appended;
        var first = fixture.Read();
        // As Scene does: one partition keeps its pack open across captures while another link's partition builds.
        using (first.Store!.Open(_ => null, _ => false)) { // a holder: a link pack opens only witnessed; this one samples nothing
            var second = fixture.Read();
            Assert.That((second.Reuse!.Held, second.Reuse.Hits, second.Reuse.Appended), Is.EqualTo((false, n, 0)), "Concurrent readers share immutable segments.");
            fixture.AssertFresh(second);
        }
    }

    [Test]
    public void RotatedAndMirroredInstancesPlaceRecordsAsANativeHostFrameCaptureDoes(UIApplication uiApplication) {
        using var fixture = new Fixture(uiApplication.Application, cylinder: true);
        var n = fixture.Read().Reuse!.Appended;
        using (var transaction = new Transaction(fixture.Host, "Rotate link instance")) {
            transaction.Start();
            ElementTransformUtils.MoveElement(fixture.Host, fixture.Link.Id, new XYZ(7, 3, 0));
            ElementTransformUtils.RotateElement(fixture.Host, fixture.Link.Id, Line.CreateBound(new XYZ(7, 3, 0), new XYZ(7, 3, 1)), Math.PI / 6);
            transaction.Commit();
        }
        var rotated = fixture.Read();
        Assert.That(rotated.Reuse!.Hits, Is.EqualTo(n));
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
        Assert.That(mirrored.Reuse!.Hits, Is.EqualTo(n));
        Fixture.AssertNative(mirrored, fixture.Elements(mirrored.Doc), "mirrored");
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

    [Test]
    public void AnImportsCurvesAddressNamesItsSourceAndLevelsButItsMeshAddressDoesNot(UIApplication uiApplication) {
        var application = uiApplication.Application;
        var folder = Path.Combine(Path.GetTempPath(), "pe-import-address-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(folder);
        LinkedGeometryStore.RootOverride = Path.Combine(folder, "packs");
        Document? host = null;
        try {
            var (one, two) = (Path.Combine(folder, "one.rvt"), Path.Combine(folder, "two.rvt"));
            var source = RevitFamilyFixtureHarness.CreateProjectDocument(application);
            try {
                Fixture.Edit(source, "Cube", d => Fixture.Cube(d, 0));
                using var plans = new FilteredElementCollector(source).OfClass(typeof(ViewPlan));
                var plan = plans.Cast<ViewPlan>().First(v => !v.IsTemplate && v.ViewType == ViewType.FloorPlan);
                using (var options = new DWGExportOptions()) source.Export(folder, "plan", [plan.Id], options);
                Fixture.Edit(source, "Import", d => {
                    using var options = new DWGImportOptions { ThisViewOnly = false };
                    d.Import(Path.Combine(folder, "plan.dwg"), options, plan, out var id);
                    return d.GetElement(id);
                });
                source.SaveAs(one);
            } finally { source.Close(false); }
            Fixture.Session(application, one, d => Fixture.Edit(d, "Later save session", e => Fixture.Cube(e, 100)), null);
            File.Copy(one, two);
            host = RevitFamilyFixtureHarness.CreateProjectDocument(application);
            var links = Fixture.Edit(host, "Link both", d => new[] { one, two }.Select(path => {
                using var options = new RevitLinkOptions(false);
                var type = RevitLinkType.Create(d, ModelPathUtils.ConvertUserVisiblePathToModelPath(path), options);
                return RevitLinkInstance.Create(d, type.ElementId);
            }).ToList());
            (string? Mesh, string? Curves) Addresses(RevitLinkInstance link) {
                var doc = link.GetLinkDocument()!;
                using var imports = new FilteredElementCollector(doc).OfClass(typeof(ImportInstance));
                var import = imports.Cast<ImportInstance>().Single();
                var store = LinkedGeometryStore.ForLink(doc, Transform.Identity)!;
                return (store.Address(import, false), store.Address(import, true));
            }
            var (a, b) = (Addresses(links[0]), Addresses(links[1]));
            TestContext.Progress.WriteLine($"one {a}");
            TestContext.Progress.WriteLine($"two {b}");
            Assert.That(a.Mesh, Is.Not.Null.And.EqualTo(b.Mesh), "The import's mesh record is one element version in both files.");
            Assert.That(a.Curves, Is.Not.Null.And.Not.EqualTo(b.Curves), "Its ribbons are never reused across Sources.");

            var type = (RevitLinkType)host.GetElement(links[0].GetTypeId());
            type.Unload(null);
            Fixture.Session(application, one, d => Fixture.Edit(d, "Raise a level", e => {
                using var imports = new FilteredElementCollector(e).OfClass(typeof(ImportInstance));
                var placed = imports.Single().LevelId;
                using var levels = new FilteredElementCollector(e).OfClass(typeof(Level));
                var level = levels.Cast<Level>().First(l => l.Id != placed); // raising the import's own level moves the import
                level.Elevation += 1;
                return level;
            }), null);
            type.Reload();
            var raised = Addresses(links[0]);
            TestContext.Progress.WriteLine($"raised {raised}");
            Assert.That(raised.Mesh, Is.EqualTo(a.Mesh), "A level edit leaves the import's version unchanged.");
            Assert.That(raised.Curves, Is.Not.Null.And.Not.EqualTo(a.Curves), "The ribbons read the levels, so their address moves with them.");
        } finally {
            host?.Close(false);
            LinkedGeometryStore.RootOverride = null;
            Directory.Delete(folder, true);
        }
    }

    [Test]
    public void TripwireDiscardsAPackWithOneCorruptedVertexBeforeAnyHit(UIApplication uiApplication) =>
        AssertCorruptionDiscarded(uiApplication, payload => {
            using var reader = new BinaryReader(new MemoryStream(payload), Encoding.UTF8);
            reader.ReadString(); // address
            reader.ReadString(); // host document key
            if (reader.ReadBoolean()) reader.ReadString();
            reader.ReadString(); // subject
            reader.ReadByte(); reader.ReadByte(); // acquisition outcome and reason
            if (reader.ReadInt32() == 0) return false; // No cube geometry
            payload[payload.Length - 40] ^= 1; // the low mantissa bit of the last triangle's first coordinate
            return true;
        }, mismatched: 1);

    [Test]
    public void TripwireDiscardsAPackWhosePayloadVersionNoLongerMatchesItsKey(UIApplication uiApplication) =>
        AssertCorruptionDiscarded(uiApplication, payload => {
            using var reader = new BinaryReader(new MemoryStream(payload), Encoding.UTF8);
            var text = reader.ReadString();
            var start = (int)reader.BaseStream.Position - Encoding.UTF8.GetByteCount(text);
            var at = start + text.IndexOf('|') + 1; // first hex digit of `UniqueId|VersionGuid|kind`
            payload[at] = (byte)(payload[at] == (byte)'0' ? '1' : '0');
            return true;
        }, mismatched: 0);

    private static void AssertCorruptionDiscarded(UIApplication uiApplication, Func<byte[], bool> corrupt, int mismatched) {
        // Only the cubes are read, so the pack holds fewer records than the tripwire's minimum sample and every one is re-read.
        using var fixture = new Fixture(uiApplication.Application, cubesOnly: true);
        var path = Directory.GetFiles(fixture.Read().Store!.SegmentDirectory, "*.pseg").Single();
        Fixture.Rewrite(path, corrupt);
        LinkedGeometryStore.ResetIndexForTests(Path.GetDirectoryName(path)!); // Reopen the rewritten directory from disk.
        var read = fixture.Read();
        Assert.That(read.Reuse!.Hits, Is.Zero, "No record is served from a pack the tripwire refused.");
        Assert.That((read.Reuse.Discarded, read.Reuse.Mismatched), Is.EqualTo((true, mismatched)));
        fixture.AssertFresh(read);
        // The rejected segment was replaced with this lifetime's fresh captures under a new generation, served unsampled.
        var again = fixture.Read();
        Assert.That((again.Reuse!.Hits, again.Reuse.Sampled, again.Reuse.Discarded), Is.EqualTo((read.Reuse.Appended, 0, false)));
        fixture.AssertFresh(again);
        // A new process's tripwire runs over every refilled record, the corrupted one included, and finds them fresh.
        LinkedGeometryStore.Witnessed.Clear();
        var later = fixture.Read();
        Assert.That((later.Reuse!.Hits, later.Reuse.Mismatched, later.Reuse.Discarded), Is.EqualTo((read.Reuse.Appended, 0, false)));
        Assert.That(later.Reuse.Sampled, Is.EqualTo(read.Reuse.Appended), "Every record of the refilled pack was re-read.");
        fixture.AssertFresh(later);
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
            LinkedGeometryStore.RootOverride = Path.Combine(this._folder, "packs"); // the shared pack of a real cache is never touched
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
                LinkedGeometryStore.RootOverride = null; // a throw here never reaches Dispose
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

        /// <summary>Every served row and triangle equals a link-frame capture that bypasses the pack, placed by the one placement law.</summary>
        public void AssertFresh(Pe.Revit.Space.Partition partition) {
            var rows = new List<PrimRow>();
            var triangles = new List<Tri>();
            foreach (var element in this.Elements(partition.Doc).Where(Ingest.Allowed)) {
                var (own, mesh) = (new List<PrimRow>(), new List<Tri>());
                Ingest.Element(element, 0, 0, mesh, Transform.Identity, own, new GeometryRead(), false);
                var placed = LinkedGeometryStore.Place(new LinkedGeometryStore.Geometry(own.ToArray(), mesh.ToArray(),
                    new Acquisition(partition.Placement, element.UniqueId, AcquisitionOutcome.Empty, AcquisitionReason.None)), partition.Store!.Frame);
                triangles.AddRange(placed.Triangles.Select(t => t with { Prim = rows.Count + t.Prim }));
                rows.AddRange(placed.Rows.Select(row => row with { Source = partition.Source }));
            }
            Assert.That(JsonConvert.SerializeObject(partition.Prims), Is.EqualTo(JsonConvert.SerializeObject(rows)), "Served rows equal fresh rows.");
            Assert.That(partition.Tris, Is.EqualTo(triangles.ToArray()), "Served triangles equal fresh triangles.");
        }

        /// <summary>Served rows and triangles against a capture made natively in the host frame (<see cref="Ingest.Element" /> with
        ///     the instance transform), which a placed link-frame record must equal, Medium or Fine choice included.</summary>
        public static void AssertNative(Pe.Revit.Space.Partition partition, IEnumerable<Element> elements, string what) {
            var (rows, triangles) = (new List<PrimRow>(), new List<Tri>());
            foreach (var element in elements.Where(Ingest.Allowed)) {
                var (own, mesh) = (new List<PrimRow>(), new List<Tri>());
                Ingest.Element(element, 0, 0, mesh, partition.Transform, own, new GeometryRead(), false);
                triangles.AddRange(mesh.Select(t => t with { Prim = rows.Count + t.Prim }));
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

        /// <summary>Rewrites the first record <paramref name="corrupt" /> accepts and recomputes its checksum, so only the tripwire or
        ///     the key check can see it.</summary>
        public static void Rewrite(string pack, Func<byte[], bool> corrupt) {
            var bytes = File.ReadAllBytes(pack);
            using var reader = new BinaryReader(new MemoryStream(bytes), Encoding.UTF8);
            reader.ReadInt64(); reader.ReadString(); reader.ReadBytes(16);
            var header = (int)reader.BaseStream.Position;
            var footer = bytes.Length - 12 - checked((int)BitConverter.ToInt64(bytes, bytes.Length - 12));
            reader.BaseStream.Position = footer;
            reader.ReadString(); // worksets
            var count = reader.ReadInt32();
            for (var i = 0; i < count; i++) {
                reader.ReadString();
                var offset = reader.ReadInt32();
                var length = reader.ReadInt32();
                var checksum = (int)reader.BaseStream.Position;
                reader.ReadBytes(32);
                var payload = bytes.Skip(offset).Take(length).ToArray();
                if (!corrupt(payload)) continue;
                using var hash = SHA256.Create();
                payload.CopyTo(bytes, offset);
                hash.ComputeHash(payload).CopyTo(bytes, checksum);
                var digest = bytes.Length - 12 - 32;
                hash.ComputeHash(bytes.Take(header).Concat(bytes.Skip(footer).Take(digest - footer)).ToArray()).CopyTo(bytes, digest);
                File.WriteAllBytes(pack, bytes);
                return;
            }
            Assert.Fail("No record accepted the corruption.");
        }

        public void Dispose() {
            this.Host.Close(false);
            LinkedGeometryStore.RootOverride = null;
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
