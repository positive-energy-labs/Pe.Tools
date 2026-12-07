using Pe.Revit.Space;
using Pe.Shared.RevitData.Space;
using System.IO;
using Vector3 = System.Numerics.Vector3;

namespace Pe.Revit.Tests;

public sealed class SpaceGeometryIndexBoundProofTests {
    [Test]
    public void GeometryPackAtItsKeyLimitAdmitsNothingNewAndKeepsServing() {
        const int limit = LinkedGeometryStore.MaxIndexEntries;
        var directory = Path.Combine(Path.GetTempPath(), "pe-index-bound-" + Guid.NewGuid().ToString("N"));
        var path = Path.Combine(directory, "geometry.pack");
        try {
            // A scanned pack over the limit is discarded before anything is served.
            using (var initial = new LinkedGeometryStore(directory).Open()) initial.Read("cached", () => Sample(1));
            using (var stream = new FileStream(path, FileMode.Append, FileAccess.Write))
            using (var writer = new BinaryWriter(stream))
                for (var i = 0; i < limit; i++) WriteStructuralRecord(writer, i);
            using (var overflow = new LinkedGeometryStore(directory).Open()) {
                Assert.That(overflow.Read("cached", () => Sample(3)).Rows.Single().ElementId, Is.EqualTo(3),
                    "An over-limit pack fails closed when scanned, without returning stale cached geometry.");
                Assert.That(overflow.Stats.Discarded, Is.True);
            }
            File.Delete(path); // The discard refilled the pack with "cached"; the next case starts from none.

            using (var initial = new LinkedGeometryStore(directory).Open()) initial.Read("cached", () => Sample(1));
            var original = File.ReadAllBytes(path);
            using (var stream = new FileStream(path, FileMode.Append, FileAccess.Write))
            using (var writer = new BinaryWriter(stream)) {
                for (var i = 0; i < limit - 1; i++) WriteStructuralRecord(writer, i);
                // Duplicate keys replace their offset; they must not consume another index entry.
                writer.Write(original, 25, original.Length - 25); // The first record, after the pack header.
            }
            using (var bounded = new LinkedGeometryStore(directory).Open()) {
                Assert.That(bounded.Read("cached", () => throw new InvalidOperationException("Exactly the distinct-key limit remains readable"))
                    .Rows.Single().ElementId, Is.EqualTo(1));
                var captures = 0;
                LinkedGeometryStore.Geometry Fresh() { captures++; return Sample(2); }
                Assert.That(bounded.Read("one-more-distinct-key", Fresh).Rows.Single().ElementId, Is.EqualTo(2),
                    "A full pack returns the just-captured geometry.");
                Assert.That(bounded.Read("cached", Fresh).Rows.Single().ElementId, Is.EqualTo(1),
                    "A full pack keeps serving what it holds.");
                Assert.That(captures, Is.EqualTo(1));
                Assert.That((bounded.Stats.Full, bounded.Stats.Discarded), Is.EqualTo((true, false)));
            }
            using (var reopened = new LinkedGeometryStore(directory).Open()) {
                Assert.That(reopened.Read("cached", () => throw new InvalidOperationException("A full pack stays")).Rows.Single().ElementId, Is.EqualTo(1));
                Assert.That(reopened.Read("one-more-distinct-key", () => Sample(2)).Rows.Single().ElementId, Is.EqualTo(2), "The refused key was never admitted.");
            }
        } finally {
            if (Directory.Exists(directory)) Directory.Delete(directory, true);
        }
    }

    private static void WriteStructuralRecord(BinaryWriter writer, int index) {
        var key = new byte[32];
        BitConverter.GetBytes(index).CopyTo(key, 0);
        writer.Write(key);
        writer.Write(1);
        writer.Write(new byte[32]);
        writer.Write((byte)0);
    }

    private static LinkedGeometryStore.Geometry Sample(long id) => new([
        new PrimRow(0, id, id.ToString(), "Generic Models", PrimKind.Solid, new Aabb(0, 0, 0, 2, 2, 0), 1)
    ], [new Tri { A = Vector3.Zero, B = new Vector3(2, 0, 0), C = new Vector3(0, 2, 0), Prim = 0 }],
        new Acquisition(new Pe.Shared.RevitData.Space.Placement("test", null), id.ToString(), AcquisitionOutcome.Acquired, AcquisitionReason.None));
}
