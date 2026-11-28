using System.IO;
using System.Security.Cryptography;
using System.Text;
using Newtonsoft.Json;
using Pe.Revit.Space;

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
        Assert.That(repeat.Reuse.Sampled, Is.EqualTo(Math.Min(n, 4)), "The tripwire re-read its sample before the first hit.");
        fixture.AssertFresh(repeat);

        fixture.Type.Unload(null);
        fixture.Type.Reload();
        var reloaded = fixture.Read();
        Assert.That((reloaded.Reuse!.Hits, reloaded.Reuse.Appended), Is.EqualTo((n, 0)), "Unload then reload of one file reuses every element.");
        fixture.AssertFresh(reloaded);

        fixture.Type.Unload(null);
        File.Copy(fixture.Version2, fixture.LinkPath, true);
        fixture.Type.Reload();
        var newer = fixture.Read();
        Assert.That((newer.Reuse!.Hits, newer.Reuse.Misses, newer.Reuse.Volatile), Is.EqualTo((n - 1, 2, 1)),
            "A new version at the same path re-reads only the moved cube and the first far cube, now older than the last save; the newest is refused.");
        Assert.That(newer.Prims.Where(row => row.UniqueId == fixture.Moved).Min(row => row.Box.MinY), Is.EqualTo(5).Within(1e-5));
        fixture.AssertFresh(newer);

        fixture.Type.LoadFrom(ModelPathUtils.ConvertUserVisiblePathToModelPath(fixture.Version1), null);
        var other = fixture.Read();
        Assert.That((other.Reuse!.Hits, other.Reuse.Appended), Is.EqualTo((n, 0)), "Reuse crosses Sources: Reload From another file serves every stored element version.");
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
        var warm = Capture();
        Assert.That((warm.Reuse.Hits, warm.Reuse.Misses, warm.Reuse.Sampled, warm.Reuse.Mismatched, warm.Reuse.Discarded), Is.EqualTo((3, 0, 3, 0, false)),
            "The second process serves every cube after the tripwire re-read them.");
        Assert.That(warm.Bytes, Is.EqualTo(cold.Bytes), "The served scene's vertices equal the captured scene's.");
        Assert.That(warm.Elements, Is.EqualTo(cold.Elements));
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
    public void TripwireDiscardsAPackWithOneCorruptedVertexBeforeAnyHit(UIApplication uiApplication) =>
        AssertCorruptionDiscarded(uiApplication, payload => {
            if (Fields(payload).Triangles == 0) return false;
            payload[payload.Length - 40] ^= 1; // the low mantissa bit of the last triangle's first coordinate
            return true;
        }, mismatched: 1);

    [Test]
    public void TripwireDiscardsAPackWhosePayloadVersionNoLongerMatchesItsKey(UIApplication uiApplication) =>
        AssertCorruptionDiscarded(uiApplication, payload => {
            var (text, start, _) = Fields(payload);
            var at = start + text.IndexOf('|') + 1; // first hex digit of `UniqueId|VersionGuid|kind`
            payload[at] = (byte)(payload[at] == (byte)'0' ? '1' : '0');
            return true;
        }, mismatched: 0);

    /// <summary>The payload's key text, the offset where it starts, and its triangle count (the layout `LinkedGeometryStore.Encode` writes).</summary>
    private static (string Text, int Start, int Triangles) Fields(byte[] payload) {
        using var reader = new BinaryReader(new MemoryStream(payload), Encoding.UTF8);
        reader.ReadInt32();
        var text = reader.ReadString();
        var start = (int)reader.BaseStream.Position - Encoding.UTF8.GetByteCount(text);
        reader.ReadString(); reader.ReadString(); reader.ReadString(); // worksets, rows, acquisition
        return (text, start, reader.ReadInt32());
    }

    private static void AssertCorruptionDiscarded(UIApplication uiApplication, Func<byte[], bool> corrupt, int mismatched) {
        // Only the cubes are read, so the pack holds fewer records than the tripwire's minimum sample and every one is re-read.
        using var fixture = new Fixture(uiApplication.Application, cubesOnly: true);
        var path = fixture.Read().Store!.PackPath;
        Fixture.Rewrite(path, corrupt);
        LinkedGeometryStore.Witnessed.Clear(); // as a new process: the tripwire has not run on this pack
        var read = fixture.Read();
        Assert.That(read.Reuse!.Hits, Is.Zero, "No record is served from a pack the tripwire refused.");
        Assert.That((read.Reuse.Discarded, read.Reuse.Mismatched), Is.EqualTo((true, mismatched)));
        fixture.AssertFresh(read);
        // The pack was emptied in place and refilled with fresh captures under a new generation, whose tripwire now runs
        // over the record that was corrupted and finds it fresh.
        var again = fixture.Read();
        Assert.That((again.Reuse!.Hits, again.Reuse.Mismatched, again.Reuse.Discarded), Is.EqualTo((read.Reuse.Appended, 0, false)));
        Assert.That(again.Reuse.Sampled, Is.EqualTo(read.Reuse.Appended), "Every record of the refilled pack was re-read.");
        fixture.AssertFresh(again);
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

        public Fixture(Autodesk.Revit.ApplicationServices.Application application, bool cubesOnly = false) {
            this._cubesOnly = cubesOnly;
            Directory.CreateDirectory(this._folder);
            LinkedGeometryStore.RootOverride = Path.Combine(this._folder, "packs"); // the shared pack of a real cache is never touched
            // An element edited in a file's last save session carries the document version GUID the link loads with
            // (all 83 elements of a one-session file did, R2026), and is never stored. So each version ends with a
            // separate save session that only adds a far cube, and the cubes under test are older than it.
            var source = RevitFamilyFixtureHarness.CreateProjectDocument(application);
            try {
                this.Moved = Edit(source, "Create link cubes", d => { var a = Cube(d, 0); Cube(d, 10); Cube(d, 20); return a; }).UniqueId;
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
        }

        /// <summary>One verb-shaped read of the whole link, as <c>SpaceWorld.Prepare</c> builds a link partition.</summary>
        public Pe.Revit.Space.Partition Read() {
            var doc = this.Link.GetLinkDocument()!;
            var partition = new Pe.Revit.Space.Partition(1, doc, SourceKind.RevitLink, this.Link.Id.Value(), this.Link.GetTotalTransform(), null, this.Link.UniqueId);
            partition.Build(0, this.Elements(doc), false);
            return partition;
        }

        private IList<Element> Elements(Document doc) {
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

        /// <summary>Rewrites the first record <paramref name="corrupt" /> accepts and recomputes its checksum, so only the tripwire or
        ///     the key check can see it.</summary>
        public static void Rewrite(string pack, Func<byte[], bool> corrupt) {
            var bytes = File.ReadAllBytes(pack);
            const int key = 32, length = 4, checksum = 32;
            using var header = new BinaryReader(new MemoryStream(bytes), Encoding.UTF8);
            header.ReadInt64(); header.ReadString(); header.ReadBytes(16); // signature and schema, identity, generation nonce
            for (var at = (int)header.BaseStream.Position; at < bytes.Length;) {
                var size = BitConverter.ToInt32(bytes, at + key);
                var body = at + key + length + checksum;
                var payload = bytes.Skip(body).Take(size).ToArray();
                if (corrupt(payload)) {
                    using var hash = SHA256.Create();
                    var digest = hash.ComputeHash(bytes.Skip(at).Take(key).Concat(BitConverter.GetBytes(size)).Concat(payload).ToArray());
                    Array.Copy(digest, 0, bytes, at + key + length, checksum);
                    Array.Copy(payload, 0, bytes, body, size);
                    File.WriteAllBytes(pack, bytes);
                    return;
                }
                at = body + size;
            }
            Assert.Fail("No record accepted the corruption.");
        }

        public void Dispose() {
            this.Host.Close(false);
            LinkedGeometryStore.RootOverride = null;
            if (Directory.Exists(this._folder)) Directory.Delete(this._folder, true);
        }

        private static void Session(Autodesk.Revit.ApplicationServices.Application application, string path, Action<Document> edit, string? saveAs) {
            var doc = application.OpenDocumentFile(path);
            try {
                edit(doc);
                if (saveAs is null) doc.Save(); else doc.SaveAs(saveAs);
            } finally { doc.Close(false); }
        }

        private static DirectShape Edit(Document doc, string name, Func<Document, DirectShape> edit) {
            using var transaction = new Transaction(doc, name);
            transaction.Start();
            var shape = edit(doc);
            transaction.Commit();
            return shape;
        }

        private static DirectShape Cube(Document doc, double x) {
            var points = new[] { new XYZ(x, 0, 0), new XYZ(x + 1, 0, 0), new XYZ(x + 1, 1, 0), new XYZ(x, 1, 0) };
            var loop = new CurveLoop();
            for (var i = 0; i < points.Length; i++) loop.Append(Line.CreateBound(points[i], points[(i + 1) % points.Length]));
            var shape = DirectShape.CreateElement(doc, new ElementId(BuiltInCategory.OST_GenericModel));
            shape.SetShape([GeometryCreationUtilities.CreateExtrusionGeometry([loop], XYZ.BasisZ, 1)]);
            return shape;
        }
    }
}
