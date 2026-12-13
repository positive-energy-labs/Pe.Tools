using System.IO;
using System.Numerics;
using System.Runtime.CompilerServices;
using Pe.Revit.Space;
using Pe.Shared.RevitData.Space;

namespace Pe.Revit.Tests;

public sealed class SpaceGeometryOwnershipProofTests {
    [Test]
    public void DiskGeometryReusesUncroppedElementsAndRecapturesMissingOrCorruptEntries() {
        var directory = Path.Combine(Path.GetTempPath(), "pe-linked-geometry-" + Guid.NewGuid().ToString("N"));
        try {
            var captures = 0;
            LinkedGeometryStore.Geometry Capture() {
                captures++;
                return new LinkedGeometryStore.Geometry([
                    new PrimRow(0, 7, "element", "Generic Models", PrimKind.Solid, new Aabb(0, 0, 0, 2, 2, 0), 1)
                ], [new Tri { A = Vector3.Zero, B = new Vector3(2, 0, 0), C = new Vector3(0, 2, 0), Prim = 0 }], new Acquisition(new Pe.Shared.RevitData.Space.Placement("test", null), "element", AcquisitionOutcome.Acquired, AcquisitionReason.None));
            }
            var store = new LinkedGeometryStore(directory);
            var first = store.Read("element", Capture, 7);
            var second = new LinkedGeometryStore(directory).Read("element", Capture, 7);
            Assert.That(captures, Is.EqualTo(1), "A second operation reads geometry without extraction.");
            Assert.That(second.Rows, Is.EqualTo(first.Rows));
            Assert.That(second.Triangles[0].B, Is.EqualTo(new Vector3(2, 0, 0)));
            var file = Directory.GetFiles(directory, "*.pseg").Single();
            File.WriteAllBytes(file, [1, 2, 3]);
            store.Read("element", Capture, 7);
            Assert.That(captures, Is.EqualTo(2), "Corrupt entries recapture.");
            File.Delete(Directory.GetFiles(directory, "*.pseg").Single());
            store.Read("element", Capture, 7);
            Assert.That(captures, Is.EqualTo(3), "Missing entries recapture.");
            new LinkedGeometryStore(Path.Combine(directory, "new-generation")).Read("element", Capture, 7);
            Assert.That(captures, Is.EqualTo(4), "Another pack identity cannot reuse its entries.");
        } finally { if (Directory.Exists(directory)) Directory.Delete(directory, true); }
    }

    [Test]
    public void GeometryPackReusesOverlappingScopesWithoutOneFilePerElement() {
        var directory = Path.Combine(Path.GetTempPath(), "pe-linked-pack-" + Guid.NewGuid().ToString("N"));
        try {
            var captures = new List<string>();
            LinkedGeometryStore.Geometry Read(LinkedGeometryStore store, string key, long id) => store.Read(key, () => {
                captures.Add(key);
                return Sample(id);
            }, id);
            using (var first = new LinkedGeometryStore(directory).Open()) {
                Read(first, "a/mesh", 1);
                Read(first, "b/mesh", 2);
            }
            using (var overlap = new LinkedGeometryStore(directory).Open()) {
                Assert.That(Read(overlap, "b/mesh", 2).Rows.Single().ElementId, Is.EqualTo(2));
                Read(overlap, "c/mesh", 3);
            }
            using (var repeated = new LinkedGeometryStore(directory).Open()) {
                Read(repeated, "a/mesh", 1);
                Read(repeated, "b/mesh", 2);
                Read(repeated, "c/mesh", 3);
            }
            Assert.That(captures, Is.EqualTo(new[] { "a/mesh", "b/mesh", "c/mesh" }));
            Assert.That(Directory.GetFiles(directory, "*.pseg"), Has.Length.EqualTo(2));
        } finally { if (Directory.Exists(directory)) Directory.Delete(directory, true); }
    }

    [Test]
    public void CorruptRecordDiscardsItsEntireSegment() {
        var directory = Path.Combine(Path.GetTempPath(), "pe-linked-pack-" + Guid.NewGuid().ToString("N"));
        try {
            using (var first = new LinkedGeometryStore(directory).Open()) {
                first.Read("a", () => Sample(1), 1);
                first.Read("b", () => Sample(2), 2);
            }
            var path = Directory.GetFiles(directory, "*.pseg").Single();
            using (var file = new FileStream(path, FileMode.Open, FileAccess.ReadWrite)) {
                file.Position = 25; // First payload after magic, schema, empty identity and nonce.
                var original = file.ReadByte();
                file.Position--;
                file.WriteByte((byte)(original ^ 1));
            }
            var captures = 0;
            using (var repair = new LinkedGeometryStore(directory).Open()) {
                Assert.That(repair.Read("b", () => throw new InvalidOperationException("A good entry read before the anomaly is served"), 2).Rows.Single().ElementId, Is.EqualTo(2));
                Assert.That(repair.Read("a", () => { captures++; return Sample(3); }, 3).Rows.Single().ElementId, Is.EqualTo(3));
                Assert.That(repair.Stats.Discarded, Is.True);
                Assert.That(File.Exists(path), Is.False, "The entire rejected generation is gone.");
                Assert.That(repair.Read("b", () => { captures++; return Sample(2); }, 2).Rows.Single().ElementId, Is.EqualTo(2));
            }
            Assert.That(captures, Is.EqualTo(2), "After the discard every element is captured fresh.");
            using (var reopened = new LinkedGeometryStore(directory).Open())
                Assert.That(reopened.Read("a", () => throw new InvalidOperationException("The refilled pack serves"), 3).Rows.Single().ElementId, Is.EqualTo(3),
                    "The discarding operation published a fresh generation.");
        } finally { if (Directory.Exists(directory)) Directory.Delete(directory, true); }
    }

    [TestCase(false)]
    [TestCase(true)]
    public void InterruptedPublicationLeavesEarlierSegmentsIntact(bool truncatePayload) {
        var directory = Path.Combine(Path.GetTempPath(), "pe-linked-pack-" + Guid.NewGuid().ToString("N"));
        try {
            new LinkedGeometryStore(directory).Read("a", () => Sample(1), 1);
            var first = Directory.GetFiles(directory, "*.pseg").Single();
            var original = File.ReadAllBytes(first);
            new LinkedGeometryStore(directory).Read("b", () => Sample(2), 2);
            var second = Directory.GetFiles(directory, "*.pseg").Single(p => p != first);
            if (truncatePayload) {
                using var file = new FileStream(second, FileMode.Open, FileAccess.Write);
                file.SetLength(32);
            } else File.Move(second, second + ".tmp");
            using (var recovered = new LinkedGeometryStore(directory).Open()) {
                Assert.That(recovered.Stats.Discarded, Is.EqualTo(truncatePayload));
                recovered.Read("a", () => throw new InvalidOperationException("Earlier generation must survive"), 1);
                recovered.Read("b", () => Sample(3), 3);
                Assert.That(recovered.Stats.Misses, Is.EqualTo(1));
            }
            Assert.That(File.ReadAllBytes(first), Is.EqualTo(original));
            Assert.That(new LinkedGeometryStore(directory).Read("b", () => throw new InvalidOperationException(), 3).Rows[0].ElementId, Is.EqualTo(3));
        } finally { if (Directory.Exists(directory)) Directory.Delete(directory, true); }
    }

    [Test]
    public void ImpossibleFooterLengthIsRejectedBeforeAllocation() {
        var directory = Path.Combine(Path.GetTempPath(), "pe-linked-pack-" + Guid.NewGuid().ToString("N"));
        try {
            new LinkedGeometryStore(directory).Read("a", () => Sample(1), 1);
            var path = Directory.GetFiles(directory, "*.pseg").Single();
            using (var file = new FileStream(path, FileMode.Open, FileAccess.Write))
            using (var writer = new BinaryWriter(file)) {
                file.Position = file.Length - 12;
                writer.Write(long.MaxValue);
            }
            LinkedGeometryStore.ResetIndexForTests(directory);
            using var recovered = new LinkedGeometryStore(directory).Open();
            Assert.That(recovered.Stats.Discarded, Is.True);
            Assert.That(File.Exists(path), Is.False);
            Assert.That(recovered.Read("a", () => Sample(2), 2).Rows.Single().ElementId, Is.EqualTo(2));
        } finally { if (Directory.Exists(directory)) Directory.Delete(directory, true); }
    }

    private static LinkedGeometryStore.Geometry Sample(long id) => new([
        new PrimRow(0, id, id.ToString(), "Generic Models", PrimKind.Solid, new Aabb(0, 0, 0, 2, 2, 0), 1)
    ], [new Tri { A = Vector3.Zero, B = new Vector3(2, 0, 0), C = new Vector3(0, 2, 0), Prim = 0 }], new Acquisition(new Pe.Shared.RevitData.Space.Placement("test", null), id.ToString(), AcquisitionOutcome.Acquired, AcquisitionReason.None));

    [Test]
    public void PreparedWorldDoesNotSurviveItsOperation(UIApplication uiApplication) {
        var doc = RevitFamilyFixtureHarness.CreateProjectDocument(uiApplication.Application);
        try {
            var reference = PrepareAndRelease(doc);
            GC.Collect();
            GC.WaitForPendingFinalizers();
            GC.Collect();
            Assert.That(reference.IsAlive, Is.False, "Global change metadata must not retain World or its native documents and geometry.");
            Assert.That(SpaceView.Status(doc).Built, Is.False, "Status cannot prepare or retain a query world.");
        } finally { doc.Close(false); }
    }

    [MethodImpl(MethodImplOptions.NoInlining)]
    private static WeakReference PrepareAndRelease(Document doc) => new(SpaceWorld.Prepare(doc));
}
