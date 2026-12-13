using Pe.Revit.Space;
using Pe.Shared.RevitData.Space;
using System.IO;
using Vector3 = System.Numerics.Vector3;

namespace Pe.Revit.Tests;

public sealed class SpaceGeometryIndexBoundProofTests {
    [Test]
    public void SegmentAtItsKeyLimitRotatesWithoutBlockingAdmission() {
        const int limit = LinkedGeometryStore.MaxIndexEntries;
        var directory = Path.Combine(Path.GetTempPath(), "pe-index-bound-" + Guid.NewGuid().ToString("N"));
        try {
            var sample = Sample(1);
            using (var initial = new LinkedGeometryStore(directory).Open()) {
                for (var i = 0; i < limit; i++) initial.Read(i.ToString(), () => sample, 1);
                Assert.That(initial.Stats.Appended, Is.EqualTo(limit));
                initial.Read("0", Unexpected, 1);
                initial.Read("one-more", () => Sample(2), 2);
                Assert.That((initial.Stats.Full, initial.Stats.Discarded), Is.EqualTo((false, false)));
            }
            Assert.That(Directory.GetFiles(directory, "*.pseg"), Has.Length.EqualTo(2));
            using var reopened = new LinkedGeometryStore(directory).Open();
            Assert.That(reopened.Read("0", Unexpected, 1).Rows.Single().ElementId, Is.EqualTo(1));
            Assert.That(reopened.Read("one-more", Unexpected, 2).Rows.Single().ElementId, Is.EqualTo(2));
            Assert.That(reopened.Stats.Hits, Is.EqualTo(2));
        } finally {
            if (Directory.Exists(directory)) Directory.Delete(directory, true);
        }
        static LinkedGeometryStore.Geometry Unexpected() => throw new InvalidOperationException("Both segments must remain readable");
    }

    private static LinkedGeometryStore.Geometry Sample(long id) => new([
        new PrimRow(0, id, id.ToString(), "Generic Models", PrimKind.Solid, new Aabb(0, 0, 0, 2, 2, 0), 1)
    ], [new Tri { A = Vector3.Zero, B = new Vector3(2, 0, 0), C = new Vector3(0, 2, 0), Prim = 0 }],
        new Acquisition(new Pe.Shared.RevitData.Space.Placement("test", null), id.ToString(), AcquisitionOutcome.Acquired, AcquisitionReason.None));
}
